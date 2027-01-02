// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Shared test harness for mounting Stratomicon with the core `app-docs` documents plugin
 * (`STRAT-PLUGIN 0.4.0`) and an in-memory entity-blind fake CoreApi transport.
 */

import crypto from "node:crypto";

import { mountApp as mountShellApp } from "../../../frontend/app.js";
import { TransportError } from "../../../frontend/transport/errors.js";
import * as appDocsPluginModule from "../../../plugins/core/app-docs/ui/app-docs.js";
import { getBlockDirectFields } from "../../../plugins/core/app-docs/ui/nom_ast_helpers.js";
import {
    formatRawNomText,
    normalizeTabWidth,
} from "../../../plugins/core/app-docs/ui/raw_editor_editing.js";
import {
    buildRenamedVaultFolderPath,
    rewriteFolderPrefix,
    validateVaultFolderName,
} from "../../../plugins/core/app-docs/ui/workspace_helpers.js";
import { MockElement } from "./mock_dom.mjs";

export const CORE_DESIGN_ENTITY_ID = "7cOrEdEs1g";
export const TASK_TEMPLATE_ENTITY_ID = "5tPlTaSk1a";
export const WELCOME_ENTITY_ID = "4wElC0mE1a";

const BASE62_ALPHABET = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
const INTERLINK_PATTERN = /\[\[([0-9A-Za-z]{10})(?::([0-9A-Za-z]{4}(?::[0-9A-Za-z]{4})*))?(?:\|([^\]]+))?\]\]/g;
const TOP_LEVEL_ENTITY_HEADER_PATTERN = /^([a-z][a-z0-9_]*)\s+([0-9A-Za-z]{10})\s*\{/m;

/**
 * Computes a canonical `sha256:<64-lowercase-hex>` revision token for fake transport fixtures.
 * @param {string} content Raw file content.
 * @returns {string}
 */
export function computeFakeRevision(content) {
    return `sha256:${crypto.createHash("sha256").update(String(content ?? ""), "utf8").digest("hex")}`;
}

/**
 * Creates a standard `STRAT-DOC 0.1.0` `ActiveSchema` fixture matching `plugins/core/app-docs/rulesets/document.nom`.
 * @param {Partial<ActiveSchema>} [overrides] Optional extra entity/block/sub-block rules.
 * @returns {ActiveSchema}
 */
export function createDefaultActiveSchema(overrides = {}) {
    const base = {
        blockRules: [
            {
                anyField: null,
                appliesTo: { directives: ["document", "template"], kind: "explicit" },
                description: "Free-form prose text block",
                directive: "text",
                fields: [
                    {
                        description: "Text body",
                        fixedArgs: [
                            {
                                defaultValue: null,
                                description: null,
                                enumValues: [],
                                floatRange: null,
                                intRange: null,
                                kind: "fixed",
                                lengthRange: null,
                                maxArgs: null,
                                minArgs: null,
                                optional: false,
                                position: 1,
                                primitiveType: "string",
                            },
                        ],
                        maxOccurrences: 1,
                        minOccurrences: 1,
                        name: "body",
                        restArg: null,
                    },
                ],
                maxStmts: null,
                namespace: "document",
                origin: "core",
                ruleId: "tXt1",
                rulesetId: "dOcRulE001",
                subBlockRefs: [],
                subBlocksMode: "closed",
                unknownFields: "preserve",
                unknownSubBlocks: "preserve",
            },
            {
                anyField: null,
                appliesTo: { directives: ["document", "template"], kind: "explicit" },
                description: "Hierarchical section heading (H1 to H6)",
                directive: "heading",
                fields: [
                    {
                        description: "Heading level 1..6",
                        fixedArgs: [
                            {
                                defaultValue: { type: "int", value: 2 },
                                description: null,
                                enumValues: [],
                                floatRange: null,
                                intRange: { max: 6, min: 1 },
                                kind: "fixed",
                                lengthRange: null,
                                maxArgs: null,
                                minArgs: null,
                                optional: false,
                                position: 1,
                                primitiveType: "int",
                            },
                        ],
                        maxOccurrences: 1,
                        minOccurrences: 1,
                        name: "level",
                        restArg: null,
                    },
                    {
                        description: "Heading text",
                        fixedArgs: [
                            {
                                defaultValue: null,
                                description: null,
                                enumValues: [],
                                floatRange: null,
                                intRange: null,
                                kind: "fixed",
                                lengthRange: null,
                                maxArgs: null,
                                minArgs: null,
                                optional: false,
                                position: 1,
                                primitiveType: "string",
                            },
                        ],
                        maxOccurrences: 1,
                        minOccurrences: 1,
                        name: "text",
                        restArg: null,
                    },
                    {
                        description: "Decimal numbering flag",
                        fixedArgs: [
                            {
                                defaultValue: { type: "bool", value: false },
                                description: null,
                                enumValues: [],
                                floatRange: null,
                                intRange: null,
                                kind: "fixed",
                                lengthRange: null,
                                maxArgs: null,
                                minArgs: null,
                                optional: false,
                                position: 1,
                                primitiveType: "bool",
                            },
                        ],
                        maxOccurrences: 1,
                        minOccurrences: 0,
                        name: "numbered",
                        restArg: null,
                    },
                    {
                        description: "Continuous numbering flag",
                        fixedArgs: [
                            {
                                defaultValue: { type: "bool", value: true },
                                description: null,
                                enumValues: [],
                                floatRange: null,
                                intRange: null,
                                kind: "fixed",
                                lengthRange: null,
                                maxArgs: null,
                                minArgs: null,
                                optional: false,
                                position: 1,
                                primitiveType: "bool",
                            },
                        ],
                        maxOccurrences: 1,
                        minOccurrences: 0,
                        name: "continuous",
                        restArg: null,
                    },
                ],
                maxStmts: null,
                namespace: "document",
                origin: "core",
                ruleId: "hDg1",
                rulesetId: "dOcRulE001",
                subBlockRefs: [],
                subBlocksMode: "closed",
                unknownFields: "preserve",
                unknownSubBlocks: "preserve",
            },
            {
                anyField: {
                    description: "Key-value property entry",
                    fixedArgs: [
                        {
                            defaultValue: null,
                            description: null,
                            enumValues: [],
                            floatRange: null,
                            intRange: null,
                            kind: "fixed",
                            lengthRange: null,
                            maxArgs: null,
                            minArgs: null,
                            optional: false,
                            position: 1,
                            primitiveType: "string",
                        },
                    ],
                    maxOccurrences: 64,
                    minOccurrences: 0,
                    restArg: null,
                    uniqueKeys: true,
                },
                appliesTo: { directives: ["document", "template"], kind: "explicit" },
                description: "Key-value metadata properties",
                directive: "properties",
                fields: [],
                maxStmts: null,
                namespace: "document",
                origin: "core",
                ruleId: "pRp1",
                rulesetId: "dOcRulE001",
                subBlockRefs: [],
                subBlocksMode: "closed",
                unknownFields: "preserve",
                unknownSubBlocks: "preserve",
            },
            {
                anyField: null,
                appliesTo: { directives: ["document", "template"], kind: "explicit" },
                description: "Highlighted callout box",
                directive: "callout",
                fields: [
                    {
                        description: "Callout tone",
                        fixedArgs: [
                            {
                                defaultValue: { type: "enum", value: "info" },
                                description: null,
                                enumValues: ["info", "note", "warn"],
                                floatRange: null,
                                intRange: null,
                                kind: "fixed",
                                lengthRange: null,
                                maxArgs: null,
                                minArgs: null,
                                optional: false,
                                position: 1,
                                primitiveType: "enum",
                            },
                        ],
                        maxOccurrences: 1,
                        minOccurrences: 1,
                        name: "tone",
                        restArg: null,
                    },
                    {
                        description: "Optional heading",
                        fixedArgs: [
                            {
                                defaultValue: null,
                                description: null,
                                enumValues: [],
                                floatRange: null,
                                intRange: null,
                                kind: "fixed",
                                lengthRange: null,
                                maxArgs: null,
                                minArgs: null,
                                optional: false,
                                position: 1,
                                primitiveType: "string",
                            },
                        ],
                        maxOccurrences: 1,
                        minOccurrences: 0,
                        name: "heading",
                        restArg: null,
                    },
                    {
                        description: "Callout body",
                        fixedArgs: [
                            {
                                defaultValue: null,
                                description: null,
                                enumValues: [],
                                floatRange: null,
                                intRange: null,
                                kind: "fixed",
                                lengthRange: null,
                                maxArgs: null,
                                minArgs: null,
                                optional: false,
                                position: 1,
                                primitiveType: "string",
                            },
                        ],
                        maxOccurrences: 1,
                        minOccurrences: 1,
                        name: "body",
                        restArg: null,
                    },
                ],
                maxStmts: null,
                namespace: "document",
                origin: "core",
                ruleId: "cAl1",
                rulesetId: "dOcRulE001",
                subBlockRefs: [],
                subBlocksMode: "closed",
                unknownFields: "preserve",
                unknownSubBlocks: "preserve",
            },
            {
                anyField: null,
                appliesTo: { directives: ["document", "template"], kind: "explicit" },
                description: "Verbatim monospace code block with optional language label.",
                directive: "code",
                fields: [
                    {
                        description: "Optional programming or markup language label.",
                        fixedArgs: [
                            {
                                defaultValue: { type: "string", value: "" },
                                description: null,
                                enumValues: [],
                                floatRange: null,
                                intRange: null,
                                kind: "fixed",
                                lengthRange: { max: 64, min: 0 },
                                maxArgs: null,
                                minArgs: null,
                                optional: false,
                                position: 1,
                                primitiveType: "string",
                            },
                        ],
                        maxOccurrences: 1,
                        minOccurrences: 0,
                        name: "language",
                        restArg: null,
                    },
                    {
                        description: "Verbatim code snippet rendered without inline formatting or interlink parsing.",
                        fixedArgs: [
                            {
                                defaultValue: { type: "string", value: "" },
                                description: null,
                                enumValues: [],
                                floatRange: null,
                                intRange: null,
                                kind: "fixed",
                                lengthRange: null,
                                maxArgs: null,
                                minArgs: null,
                                optional: false,
                                position: 1,
                                primitiveType: "string",
                            },
                        ],
                        maxOccurrences: 1,
                        minOccurrences: 1,
                        name: "body",
                        restArg: null,
                    },
                ],
                maxStmts: 16,
                namespace: "document",
                origin: "core",
                ruleId: "cOd1",
                rulesetId: "dOcRulE001",
                subBlockRefs: [],
                subBlocksMode: "closed",
                unknownFields: "preserve",
                unknownSubBlocks: "preserve",
            },
            {
                anyField: null,
                appliesTo: { directives: ["document", "template"], kind: "explicit" },
                description: "Hierarchical list block mixing bullet, ordered, and checkable items.",
                directive: "list",
                fields: [
                    {
                        description: "Single list item pairing nesting depth (0 to 6), item kind (bullet, ordered, unchecked, checked), and inline-formatted text.",
                        fixedArgs: [
                            {
                                defaultValue: { type: "int", value: 0 },
                                description: null,
                                enumValues: [],
                                floatRange: null,
                                intRange: { max: 6, min: 0 },
                                kind: "fixed",
                                lengthRange: null,
                                maxArgs: null,
                                minArgs: null,
                                optional: false,
                                position: 1,
                                primitiveType: "int",
                            },
                            {
                                defaultValue: { type: "enum", value: "bullet" },
                                description: null,
                                enumValues: ["bullet", "ordered", "unchecked", "checked"],
                                floatRange: null,
                                intRange: null,
                                kind: "fixed",
                                lengthRange: null,
                                maxArgs: null,
                                minArgs: null,
                                optional: false,
                                position: 2,
                                primitiveType: "enum",
                            },
                            {
                                defaultValue: { type: "string", value: "" },
                                description: null,
                                enumValues: [],
                                floatRange: null,
                                intRange: null,
                                kind: "fixed",
                                lengthRange: null,
                                maxArgs: null,
                                minArgs: null,
                                optional: false,
                                position: 3,
                                primitiveType: "string",
                            },
                        ],
                        maxOccurrences: 256,
                        minOccurrences: 0,
                        name: "item",
                        restArg: null,
                    },
                ],
                maxStmts: 272,
                namespace: "document",
                origin: "core",
                ruleId: "lSt1",
                rulesetId: "dOcRulE001",
                subBlockRefs: [],
                subBlocksMode: "closed",
                unknownFields: "preserve",
                unknownSubBlocks: "preserve",
            },
            {
                anyField: null,
                appliesTo: { directives: ["document", "template"], kind: "explicit" },
                description: "Horizontal visual section divider.",
                directive: "divider",
                fields: [],
                maxStmts: 16,
                namespace: "document",
                origin: "core",
                ruleId: "dIv1",
                rulesetId: "dOcRulE001",
                subBlockRefs: [],
                subBlocksMode: "closed",
                unknownFields: "preserve",
                unknownSubBlocks: "preserve",
            },
        ],
        entityRules: [
            {
                allowBlocks: [],
                anyField: null,
                blocksMode: "open",
                description: "Core document entity",
                directive: "document",
                fields: [
                    {
                        description: "Document spec version",
                        fixedArgs: [
                            {
                                defaultValue: { type: "enum", value: "0.1.0" },
                                description: null,
                                enumValues: ["0.1.0"],
                                floatRange: null,
                                intRange: null,
                                kind: "fixed",
                                lengthRange: null,
                                maxArgs: null,
                                minArgs: null,
                                optional: false,
                                position: 1,
                                primitiveType: "enum",
                            },
                        ],
                        maxOccurrences: 1,
                        minOccurrences: 1,
                        name: "doc_spec",
                        restArg: null,
                    },
                    {
                        description: "Source template provenance",
                        fixedArgs: [
                            {
                                defaultValue: null,
                                description: null,
                                enumValues: [],
                                floatRange: null,
                                intRange: null,
                                kind: "fixed",
                                lengthRange: null,
                                maxArgs: null,
                                minArgs: null,
                                optional: false,
                                position: 1,
                                primitiveType: "entity_id",
                            },
                        ],
                        maxOccurrences: 1,
                        minOccurrences: 0,
                        name: "template",
                        restArg: null,
                    },
                    {
                        description: "Document tags",
                        fixedArgs: [],
                        maxOccurrences: 1,
                        minOccurrences: 0,
                        name: "tags",
                        restArg: {
                            defaultValue: null,
                            description: null,
                            enumValues: [],
                            floatRange: null,
                            intRange: null,
                            kind: "rest",
                            lengthRange: null,
                            maxArgs: 64,
                            minArgs: 1,
                            optional: false,
                            position: null,
                            primitiveType: "string",
                        },
                    },
                    {
                        description: "Optional ordered alternate lookup names",
                        fixedArgs: [],
                        maxOccurrences: 1,
                        minOccurrences: 0,
                        name: "aliases",
                        restArg: {
                            defaultValue: null,
                            description: null,
                            enumValues: [],
                            floatRange: null,
                            intRange: null,
                            kind: "rest",
                            lengthRange: { max: 128, min: 1 },
                            maxArgs: 64,
                            minArgs: 1,
                            optional: false,
                            position: null,
                            primitiveType: "string",
                        },
                    },
                ],
                maxBlocks: null,
                maxStmts: null,
                namespace: "document",
                origin: "core",
                ruleId: "dOc1",
                rulesetId: "dOcRulE001",
                unknownBlocks: "preserve",
                unknownFields: "preserve",
            },
            {
                allowBlocks: [],
                anyField: null,
                blocksMode: "open",
                description: "Reusable template entity",
                directive: "template",
                fields: [
                    {
                        description: "Template spec version",
                        fixedArgs: [
                            {
                                defaultValue: { type: "enum", value: "0.1.0" },
                                description: null,
                                enumValues: ["0.1.0"],
                                floatRange: null,
                                intRange: null,
                                kind: "fixed",
                                lengthRange: null,
                                maxArgs: null,
                                minArgs: null,
                                optional: false,
                                position: 1,
                                primitiveType: "enum",
                            },
                        ],
                        maxOccurrences: 1,
                        minOccurrences: 1,
                        name: "template_spec",
                        restArg: null,
                    },
                    {
                        description: "Target entity directive",
                        fixedArgs: [
                            {
                                defaultValue: { type: "ident", value: "document" },
                                description: null,
                                enumValues: [],
                                floatRange: null,
                                intRange: null,
                                kind: "fixed",
                                lengthRange: null,
                                maxArgs: null,
                                minArgs: null,
                                optional: false,
                                position: 1,
                                primitiveType: "ident",
                            },
                        ],
                        maxOccurrences: 1,
                        minOccurrences: 0,
                        name: "target_entity",
                        restArg: null,
                    },
                    {
                        description: "Template description",
                        fixedArgs: [
                            {
                                defaultValue: null,
                                description: null,
                                enumValues: [],
                                floatRange: null,
                                intRange: null,
                                kind: "fixed",
                                lengthRange: null,
                                maxArgs: null,
                                minArgs: null,
                                optional: false,
                                position: 1,
                                primitiveType: "string",
                            },
                        ],
                        maxOccurrences: 1,
                        minOccurrences: 0,
                        name: "description",
                        restArg: null,
                    },
                    {
                        description: "Template tags",
                        fixedArgs: [],
                        maxOccurrences: 1,
                        minOccurrences: 0,
                        name: "tags",
                        restArg: {
                            defaultValue: null,
                            description: null,
                            enumValues: [],
                            floatRange: null,
                            intRange: null,
                            kind: "rest",
                            lengthRange: null,
                            maxArgs: 64,
                            minArgs: 1,
                            optional: false,
                            position: null,
                            primitiveType: "string",
                        },
                    },
                    {
                        description: "Default folder path",
                        fixedArgs: [
                            {
                                defaultValue: null,
                                description: null,
                                enumValues: [],
                                floatRange: null,
                                intRange: null,
                                kind: "fixed",
                                lengthRange: { max: 256, min: 1 },
                                maxArgs: null,
                                minArgs: null,
                                optional: false,
                                position: 1,
                                primitiveType: "string",
                            },
                        ],
                        maxOccurrences: 1,
                        minOccurrences: 0,
                        name: "default_folder",
                        restArg: null,
                    },
                    {
                        description: "Starter filename pattern",
                        fixedArgs: [
                            {
                                defaultValue: null,
                                description: null,
                                enumValues: [],
                                floatRange: null,
                                intRange: null,
                                kind: "fixed",
                                lengthRange: { max: 200, min: 1 },
                                maxArgs: null,
                                minArgs: null,
                                optional: false,
                                position: 1,
                                primitiveType: "string",
                            },
                        ],
                        maxOccurrences: 1,
                        minOccurrences: 0,
                        name: "title_pattern",
                        restArg: null,
                    },
                ],
                maxBlocks: null,
                maxStmts: null,
                namespace: "document",
                origin: "core",
                ruleId: "tPl1",
                rulesetId: "dOcRulE001",
                unknownBlocks: "preserve",
                unknownFields: "preserve",
            },
        ],
        rulesets: [
            {
                description: "Core document and template entities with default building blocks",
                entityId: "dOcRulE001",
                namespace: "document",
                origin: "core",
                rulesetSpec: "0.5.0",
                version: "0.1.0",
            },
        ],
        subBlockRules: [],
    };
    return {
        blockRules: [...base.blockRules, ...(overrides.blockRules ?? [])],
        entityRules: [...base.entityRules, ...(overrides.entityRules ?? [])],
        rulesets: [...base.rulesets, ...(overrides.rulesets ?? [])],
        subBlockRules: [...base.subBlockRules, ...(overrides.subBlockRules ?? [])],
    };
}

/**
 * Creates the core `app-docs` `STRAT-PLUGIN 0.4.0` plugin descriptor fixture.
 * Exported as both `createAppDocsPluginDescriptor` and `createAppBasePluginDescriptor`.
 * @returns {PluginDescriptor}
 */
export function createAppBasePluginDescriptor() {
    return {
        active: true,
        blockHandlers: [
            {
                appliesTo: ["document", "template"],
                directive: "text",
                priority: 0,
                tagName: "stratomicon-text-block",
            },
            {
                appliesTo: ["document", "template"],
                directive: "heading",
                priority: 0,
                tagName: "stratomicon-heading-block",
            },
            {
                appliesTo: ["document", "template"],
                directive: "properties",
                priority: 0,
                tagName: "stratomicon-properties-block",
            },
            {
                appliesTo: ["document", "template"],
                directive: "callout",
                priority: 0,
                tagName: "stratomicon-callout-block",
            },
            {
                appliesTo: ["document", "template"],
                directive: "code",
                priority: 0,
                tagName: "stratomicon-code-block",
            },
            {
                appliesTo: ["document", "template"],
                directive: "list",
                priority: 0,
                tagName: "stratomicon-list-block",
            },
            {
                appliesTo: ["document", "template"],
                directive: "divider",
                priority: 0,
                tagName: "stratomicon-divider-block",
            },
        ],
        globalReadDomains: ["core", "editor", "global", "history"],
        globalWriteDomains: ["editor", "history"],
        description: "Mandatory core documents plugin.",
        enabled: true,
        entityHandlers: [
            {
                directive: "document",
                priority: 0,
                tagName: "stratomicon-document-view",
            },
            {
                directive: "template",
                priority: 0,
                tagName: "stratomicon-template-view",
            },
        ],
        fileHandlers: [],
        id: "app-docs",
        name: "Documents",
        origin: "core",
        packageFormat: "directory",
        permissions: [
            "clipboard:read",
            "clipboard:write",
            "file:read",
            "file:write",
            "settings:read",
            "settings:write",
        ],
        required: true,
        riskCategory: "inspectable_script",
        riskLabel: "Medium",
        riskLevel: "medium",
        rulesetFiles: ["rulesets/document.nom"],
        status: "active",
        sync: null,
        ui: {
            entry: "ui/app-docs.js",
            styles: "ui/app-docs.css",
            tagName: null,
        },
        uiSlots: [
            {
                capabilities: ["nom_entity_host", "vault_file_host"],
                default: true,
                icon: "documents",
                id: "documents",
                order: 10,
                placement: "top",
                region: "window",
                title: "Documents",
                windowMode: "multi",
            },
            {
                id: "editor",
                order: 20,
                region: "settings",
                title: "Editor",
            },
        ],
        vaultSeeds: [],
        version: "0.10.0",
        wasmArtifactAvailable: false,
        wasmCommands: [],
        wasmDeclared: false,
        wasmEnabled: false,
    };
}

export const createAppDocsPluginDescriptor = createAppBasePluginDescriptor;

/**
 * Creates a fake in-memory entity-blind CoreApi transport pre-seeded with welcome, design, and task template entities.
 * @param {object} [transportOptions] Optional non-.nom fixture, schema, and capability overrides.
 * @returns {object}
 */
export function createFakeTransport(transportOptions = {}) {
    const calls = {
        appendBlock: [],
        beginChangeGroup: [],
        cancelChangeGroup: [],
        copyVaultFile: [],
        createEntity: [],
        createFolder: [],
        createRawTextFile: [],
        deleteBlock: [],
        deleteEntity: [],
        deleteFolder: [],
        deleteVaultFile: [],
        finishChangeGroup: [],
        getActiveSchema: [],
        getHistorySnapshot: [],
        insertBlockAfter: [],
        listDocumentHistory: [],
        moveBlock: [],
        moveEntity: [],
        moveFolder: [],
        moveVaultFile: [],
        pluginCopyVaultFile: [],
        pluginCreateRawTextFile: [],
        pluginDeleteFolder: [],
        pluginDeleteVaultFile: [],
        pluginMoveFolder: [],
        pluginMoveVaultFile: [],
        pluginRenameFolder: [],
        pluginSettingsGet: [],
        pluginSettingsRemove: [],
        pluginSettingsSet: [],
        pluginSettingsSetBatch: [],
        rebuildIndex: [],
        removeEntityField: [],
        renameFolder: [],
        restoreDocumentVersion: [],
        revealFileInExplorer: [],
        saveEntity: [],
        saveEntityRevisions: [],
        saveRawNom: [],
        saveRawNomFile: [],
        saveRawTextFile: [],
        setEntityField: [],
        settingsGet: [],
        settingsRemove: [],
        settingsResetScope: [],
        settingsSet: [],
        settingsSetBatch: [],
        updateBlock: [],
        validateRawNom: [],
    };
    const activeSchema = transportOptions.activeSchema ?? createDefaultActiveSchema();
    const deviceSettings = {
        global: {
            editor: {
                auto_format: true,
                auto_indent: true,
                tab_width: 4,
                word_wrap: false,
                ...(transportOptions.editorConfig ?? {}),
            },
            history: {
                enabled: true,
                max_age_days: 30,
                max_entries_per_document: 50,
                max_total_bytes: 104_857_600,
                ...(transportOptions.historyConfig ?? {}),
            },
        },
        plugins: {},
    };
    let activeVaultPath = "/tmp/demo-vault";
    const vaultLocalSettings = new Map();
    const vaultSharedSettings = new Map();
    const ensureVaultTier = (tierMap) => {
        let store = tierMap.get(activeVaultPath);
        if (!store) {
            store = { global: {}, plugins: {} };
            tierMap.set(activeVaultPath, store);
        }
        return store;
    };
    const getBucketStore = (bucket) => {
        if (bucket === "vault_local") {
            return ensureVaultTier(vaultLocalSettings);
        }
        if (bucket === "vault_shared") {
            return ensureVaultTier(vaultSharedSettings);
        }
        return deviceSettings;
    };
    const mergeTierMaps = (...layers) => {
        const merged = { global: {}, plugins: {} };
        for (const layer of layers) {
            if (!layer) {
                continue;
            }
            for (const kindKey of ["global", "plugins"]) {
                for (const [scopeName, entries] of Object.entries(layer[kindKey] ?? {})) {
                    merged[kindKey][scopeName] = {
                        ...(merged[kindKey][scopeName] ?? {}),
                        ...JSON.parse(JSON.stringify(entries ?? {})),
                    };
                }
            }
        }
        return merged;
    };
    const buildFakeSettingsSnapshot = () => {
        const vaultLocal = ensureVaultTier(vaultLocalSettings);
        const vaultShared = ensureVaultTier(vaultSharedSettings);
        return {
            device: JSON.parse(JSON.stringify(deviceSettings)),
            devicePath: "/tmp/settings.json",
            effective: mergeTierMaps(deviceSettings, vaultShared, vaultLocal),
            vaultLocal: JSON.parse(JSON.stringify(vaultLocal)),
            vaultLocalPath: "/tmp/vault-local/settings.json",
            vaultShared: JSON.parse(JSON.stringify(vaultShared)),
            vaultSharedPath: `${activeVaultPath}/.stratomicon/config.nom`,
            vaultSharedWarning: null,
        };
    };
    const readScopeEntriesForView = (scope, view = "effective") => {
        const kindKey = scope?.kind === "plugin" ? "plugins" : "global";
        const scopeName = String(scope?.name ?? "");
        const snapshot = buildFakeSettingsSnapshot();
        const layer =
            view === "device"
                ? snapshot.device
                : view === "vault_local"
                  ? snapshot.vaultLocal
                  : view === "vault_shared"
                    ? snapshot.vaultShared
                    : snapshot.effective;
        return JSON.parse(JSON.stringify(layer?.[kindKey]?.[scopeName] ?? {}));
    };
    const historyEntriesByPath = new Map();
    let historySeq = 1;
    let changeGroupSeq = 1;
    const recordHistorySnapshot = (relativePath, rawContent, entityId = null, origin = "user") => {
        const effectiveHistory = readScopeEntriesForView({ kind: "global", name: "history" });
        if (effectiveHistory.enabled === false) {
            return;
        }
        const entryId = `hist-${historySeq}`;
        historySeq += 1;
        const list = historyEntriesByPath.get(relativePath) ?? [];
        list.unshift({
            changeGroupId: null,
            createdAtUtc: `2026-12-06T12:00:${String(historySeq % 60).padStart(2, "0")}Z`,
            entityId,
            entryId,
            isBinary: false,
            origin,
            rawContent,
            relativePath,
            sizeBytes: Buffer.byteLength(String(rawContent ?? ""), "utf8"),
        });
        historyEntriesByPath.set(relativePath, list);
    };
    const folders = new Set(["projects", "templates"]);
    const rawFiles = createInitialRawFiles(transportOptions);
    const invalidNomFiles = createInitialInvalidNomFiles(transportOptions);
    const unindexedEntityBackups = new Map();
    for (const rawPath of rawFiles.keys()) {
        recordAncestorFolders(folders, rawPath);
    }
    for (const invalidPath of invalidNomFiles.keys()) {
        recordAncestorFolders(folders, invalidPath);
    }
    for (const extraFolder of transportOptions.extraFolders ?? []) {
        recordFolderPathAndAncestors(folders, extraFolder);
    }
    const entities = createInitialEntities(transportOptions.extraEntities ?? []);
    const platformCapabilities = {
        externalOpenSupported: true,
        fileChooserSupported: true,
        folderPickerSupported: true,
        iosArchitectedUntested: true,
        platform: "linux",
        revealInExplorerSupported: true,
        vaultWatcherSupported: true,
        ...(transportOptions.platformCapabilities ?? {}),
    };
    let createdCounter = 1;

    const buildStats = () => {
        const countsByDirective = {};
        let blockCount = 0;
        for (const entry of entities.values()) {
            const directive = entry.file.entity.directive;
            countsByDirective[directive] = (countsByDirective[directive] ?? 0) + 1;
            blockCount += entry.file.entity.blocks.length;
        }
        return {
            blockCount,
            brokenLinkCount: 0,
            entityCount: entities.size,
            entityCountsByDirective: countsByDirective,
            linkCount: 0,
        };
    };

    const buildSummaries = () =>
        [...entities.values()].map((entry) => ({
            blockCount: entry.file.entity.blocks.length,
            directive: entry.file.entity.directive,
            fields: JSON.parse(JSON.stringify(entry.file.entity.fields)),
            id: entry.file.entity.id,
            modified: entry.file.entity.modified ?? "2026-12-06T00:00:00Z",
            relativePath: entry.relativePath,
            titlePlain: extractStemFromPath(entry.relativePath),
        }));

    const enforceOcc = Boolean(transportOptions.enforceOcc);

    const assertOccMatch = (expectedRevision, currentRevision, targetPath) => {
        if (!enforceOcc) {
            return;
        }
        if (typeof expectedRevision !== "string" || !expectedRevision.startsWith("sha256:")) {
            throw new TransportError(
                "invalid_revision",
                "Expected revision must use canonical sha256:<64-lowercase-hex> format.",
                "tauri"
            );
        }
        if (currentRevision !== expectedRevision) {
            throw new TransportError(
                "revision_conflict",
                `File ${targetPath} changed since it was last read.`,
                "tauri",
                {
                    currentRevision,
                    expectedRevision,
                }
            );
        }
    };

    const buildResolvedDetail = (entry) => ({
        ...JSON.parse(JSON.stringify(entry)),
        backlinks: resolveBacklinks(entities, entry.file.entity.id),
        outgoingLinks: resolveOutgoingLinks(entities, entry.file.entity.blocks),
        revision: entry.revision ?? computeFakeRevision(entry.rawNom),
        rulesetErrors: entry.rulesetErrors ?? [],
        stats: buildStats(),
        title: extractStemFromPath(entry.relativePath),
        validation: entry.validation ?? createValidValidationReport(entry.file.entity.directive),
    });

    return {
        calls,
        kind: "tauri",
        async createEntity(request) {
            calls.createEntity.push(JSON.parse(JSON.stringify(request)));
            const nextId = makeDeterministicEntityId(createdCounter);
            createdCounter += 1;
            const fallbackStem = (request.title || "Untitled").trim() || "Untitled";
            const relativePath = request.relativePath ?? `${fallbackStem}.nom`;
            recordAncestorFolders(folders, relativePath);
            const entityNode = {
                blocks: JSON.parse(JSON.stringify(request.blocks ?? [])),
                directive: request.directive ?? "document",
                fields: JSON.parse(JSON.stringify(request.fields ?? [])),
                id: nextId,
                modified: "2026-12-06T00:00:00Z",
            };
            if (request.attributes && Object.keys(request.attributes).length > 0) {
                entityNode.attributes = JSON.parse(JSON.stringify(request.attributes));
            }
            const file = {
                deleted: [],
                entity: entityNode,
                nomVersion: "1.0.0",
            };
            const detail = {
                backlinks: [],
                file,
                outgoingLinks: [],
                rawNom: serializeFakeNom(file),
                relativePath,
                rulesetErrors: [],
                title: extractStemFromPath(relativePath),
                validation: createValidValidationReport(file.entity.directive),
            };
            entities.set(nextId, detail);
            return buildResolvedDetail(detail);
        },
        async createFolder(relativePath) {
            calls.createFolder.push(relativePath);
            if (!relativePath || relativePath.includes("..")) {
                throw new Error("Folder path must be a safe relative vault path.");
            }
            const normalized = relativePath.trim().replace(/^\/+|\/+$/g, "");
            let prefix = "";
            for (const segment of normalized.split("/")) {
                prefix = prefix ? `${prefix}/${segment}` : segment;
                folders.add(prefix);
            }
            return [...folders].sort();
        },
        async deleteEntity(entityId) {
            calls.deleteEntity.push(entityId);
            entities.delete(entityId);
            return buildStats();
        },
        async getActiveSchema() {
            calls.getActiveSchema.push(true);
            return JSON.parse(JSON.stringify(activeSchema));
        },
        async getSettings() {
            return buildFakeSettingsSnapshot();
        },
        async getEntity(entityId) {
            const detail = entities.get(entityId);
            if (!detail) {
                throw createCodedError("entity_not_found", "Entity was not found.");
            }
            return buildResolvedDetail(detail);
        },
        async getPlatformCapabilities() {
            return { ...platformCapabilities };
        },
        async getRuntimeStatus() {
            return {
                applicationName: "Stratomicon",
                coreVersion: "0.1.0",
                eventSeq: 0,
                externalPluginsPath: null,
                health: "ready",
                mode: "local_vault",
                vaultEpoch: 1,
                vaultPath: "/tmp/demo-vault",
                vaultState: "open",
            };
        },
        async getVaultSnapshot() {
            return {
                entities: buildSummaries(),
                files: await this.listVaultFiles(),
                folders: [...folders].sort(),
                stats: buildStats(),
                vaultPath: activeVaultPath ?? "",
            };
        },
        async listEntities(filter = {}) {
            let summaries = buildSummaries();
            if (filter?.directive) {
                summaries = summaries.filter((item) => item.directive === filter.directive);
            }
            if (
                filter?.tag ||
                (filter?.entityFieldName === "tags" &&
                    (filter?.entityFieldPrefix || filter?.entityFieldValue))
            ) {
                const isPrefix = Boolean(filter?.entityFieldPrefix);
                const tagNeedle = String(
                    filter.entityFieldPrefix ?? filter.tag ?? filter.entityFieldValue
                )
                    .trim()
                    .toLowerCase();
                summaries = summaries.filter((item) => {
                    const tagsField = (item.fields ?? []).find((f) => f.name === "tags");
                    const tags = (tagsField?.arguments ?? []).map((a) =>
                        String(a.value ?? "").toLowerCase()
                    );
                    if (isPrefix) {
                        return tags.some(
                            (tag) => tag === tagNeedle || tag.startsWith(`${tagNeedle}/`)
                        );
                    }
                    return tags.includes(tagNeedle);
                });
            }
            if (filter?.searchQuery) {
                const needle = String(filter.searchQuery).trim().toLowerCase();
                summaries = summaries.filter((item) => {
                    if (
                        item.titlePlain.toLowerCase().includes(needle) ||
                        item.relativePath.toLowerCase().includes(needle) ||
                        item.id.toLowerCase().includes(needle)
                    ) {
                        return true;
                    }
                    const fullEntity = entities.get(item.id)?.file?.entity ?? null;
                    if (!fullEntity) {
                        return false;
                    }
                    for (const field of fullEntity.fields ?? []) {
                        for (const arg of field.arguments ?? []) {
                            if (String(arg?.value ?? "").toLowerCase().includes(needle)) {
                                return true;
                            }
                        }
                    }
                    for (const block of fullEntity.blocks ?? []) {
                        for (const child of block.children ?? []) {
                            if (child?.kind !== "field") {
                                continue;
                            }
                            for (const arg of child.arguments ?? []) {
                                if (String(arg?.value ?? "").toLowerCase().includes(needle)) {
                                    return true;
                                }
                            }
                        }
                    }
                    return false;
                });
            }
            return summaries;
        },
        async listFolders() {
            return [...folders].sort();
        },
        async listPlugins() {
            const extraPlugins = transportOptions.extraPlugins ?? [];
            return [createAppBasePluginDescriptor(), ...extraPlugins];
        },
        async listVaultFiles() {
            return [
                ...[...entities.values()].map((entry) => ({
                    entityDirective: entry.file.entity.directive,
                    entityId: entry.file.entity.id,
                    fileName: entry.relativePath.split("/").pop(),
                    isNom: true,
                    relativePath: entry.relativePath,
                    sizeBytes: entry.rawNom.length,
                })),
                ...[...invalidNomFiles.values()].map((entry) => ({
                    entityDirective: null,
                    entityId: null,
                    fileName: entry.fileName,
                    isNom: true,
                    relativePath: entry.relativePath,
                    sizeBytes: entry.sizeBytes,
                })),
                ...[...rawFiles.values()].map((entry) => ({
                    entityDirective: null,
                    entityId: null,
                    fileName: entry.fileName,
                    isNom: false,
                    relativePath: entry.relativePath,
                    sizeBytes: entry.sizeBytes,
                })),
            ];
        },
        async moveEntity(entityId, newRelativePath) {
            calls.moveEntity.push({ entityId, newRelativePath });
            const existing = entities.get(entityId);
            if (!existing) {
                throw new Error("Entity was not found.");
            }
            assertUniqueMoveTarget(entities, entityId, newRelativePath);
            existing.relativePath = newRelativePath;
            existing.title = extractStemFromPath(newRelativePath);
            recordAncestorFolders(folders, newRelativePath);
            return buildResolvedDetail(existing);
        },
        async moveVaultFile(oldRelativePath, newRelativePath) {
            calls.moveVaultFile.push({ newRelativePath, oldRelativePath });
            return executeFakeVaultFileMove(
                entities,
                rawFiles,
                folders,
                oldRelativePath,
                newRelativePath,
                buildResolvedDetail
            );
        },
        async openVault(rawPath) {
            activeVaultPath = rawPath ?? "/tmp/demo-vault";
            return {
                entities: buildSummaries(),
                files: await this.listVaultFiles(),
                folders: [...folders].sort(),
                stats: buildStats(),
                vaultPath: activeVaultPath,
            };
        },
        async listSyncConflicts() {
            return [];
        },
        async openVaultFile(relativePath) {
            const invalidEntry = invalidNomFiles.get(relativePath);
            if (invalidEntry) {
                return JSON.parse(JSON.stringify(invalidEntry));
            }
            for (const entityEntry of entities.values()) {
                if (entityEntry.relativePath === relativePath) {
                    return {
                        detail: buildResolvedDetail(entityEntry),
                        kind: "nom_entity",
                        relativePath,
                    };
                }
            }
            const entry = rawFiles.get(relativePath);
            if (!entry) {
                throw new Error(`Missing raw file ${relativePath}.`);
            }
            return JSON.parse(JSON.stringify(entry));
        },
        async pluginCopyVaultFile(pluginId, sourceRelativePath, targetRelativePath) {
            calls.pluginCopyVaultFile.push({ pluginId, sourceRelativePath, targetRelativePath });
            if (pluginId !== "app-docs") {
                throw createCodedError("plugin_permission_denied", "Plugin does not hold file:write permission.");
            }
            return this.copyVaultFile(sourceRelativePath, targetRelativePath);
        },
        async pluginCreateRawTextFile(pluginId, relativePath, content) {
            calls.pluginCreateRawTextFile.push({ content, pluginId, relativePath });
            if (pluginId !== "app-docs") {
                throw createCodedError("plugin_permission_denied", "Plugin does not hold file:write permission.");
            }
            return this.createRawTextFile(relativePath, content);
        },
        async pluginDeleteFolder(pluginId, relativePath, recursive = false) {
            calls.pluginDeleteFolder.push({ pluginId, recursive, relativePath });
            if (pluginId !== "app-docs") {
                throw createCodedError("plugin_permission_denied", "Plugin does not hold file:write permission.");
            }
            return this.deleteFolder(relativePath, recursive);
        },
        async pluginDeleteVaultFile(pluginId, relativePath, expectedRevision = null) {
            calls.pluginDeleteVaultFile.push({ expectedRevision, pluginId, relativePath });
            if (pluginId !== "app-docs") {
                throw createCodedError("plugin_permission_denied", "Plugin does not hold file:write permission.");
            }
            return this.deleteVaultFile(relativePath, expectedRevision);
        },
        async pluginMoveFolder(pluginId, oldRelativePath, newRelativePath) {
            calls.pluginMoveFolder.push({ newRelativePath, oldRelativePath, pluginId });
            if (pluginId !== "app-docs") {
                throw createCodedError("plugin_permission_denied", "Plugin does not hold file:write permission.");
            }
            return this.moveFolder(oldRelativePath, newRelativePath);
        },
        async pluginMoveVaultFile(pluginId, oldRelativePath, newRelativePath) {
            calls.pluginMoveVaultFile.push({ newRelativePath, oldRelativePath, pluginId });
            if (pluginId !== "app-docs") {
                throw new Error("Plugin does not hold the required file:write permission.");
            }
            return executeFakeVaultFileMove(
                entities,
                rawFiles,
                folders,
                oldRelativePath,
                newRelativePath,
                buildResolvedDetail
            );
        },
        async pluginRenameFolder(pluginId, oldRelativePath, newName) {
            calls.pluginRenameFolder.push({ newName, oldRelativePath, pluginId });
            if (pluginId !== "app-docs") {
                throw createCodedError(
                    "plugin_permission_denied",
                    "Plugin does not hold the required file:write permission."
                );
            }
            return executeFakeFolderRename(entities, rawFiles, folders, oldRelativePath, newName);
        },
        async pluginSettingsGet(request) {
            calls.pluginSettingsGet.push(request);
            const scope = request?.scope ?? { kind: "plugin", name: request?.pluginId ?? "" };
            const view = request?.view ?? "effective";
            const entries = readScopeEntriesForView(scope, view);
            if (typeof request?.key === "string" && request.key.length > 0) {
                return {
                    entries: {},
                    value: Object.hasOwn(entries, request.key) ? entries[request.key] : null,
                    view,
                };
            }
            return { entries, value: null, view };
        },
        async pluginSettingsRemove(request) {
            calls.pluginSettingsRemove.push(request);
            const bucket = request?.bucket ?? "device";
            const scope = request?.scope ?? { kind: "plugin", name: request?.pluginId ?? "" };
            const root = getBucketStore(bucket);
            const kindKey = scope.kind === "plugin" ? "plugins" : "global";
            if (root[kindKey][scope.name]) {
                delete root[kindKey][scope.name][request.key];
            }
            return {
                bucket,
                bucketEntries: readScopeEntriesForView(scope, bucket),
                effectiveEntries: readScopeEntriesForView(scope, "effective"),
                scope: { kind: scope.kind, name: scope.name },
            };
        },
        async pluginSettingsSet(request) {
            calls.pluginSettingsSet.push(request);
            const bucket = request?.bucket ?? "device";
            const scope = request?.scope ?? { kind: "plugin", name: request?.pluginId ?? "" };
            const root = getBucketStore(bucket);
            const kindKey = scope.kind === "plugin" ? "plugins" : "global";
            if (!root[kindKey][scope.name]) {
                root[kindKey][scope.name] = {};
            }
            root[kindKey][scope.name][request.key] = JSON.parse(JSON.stringify(request.value));
            return {
                bucket,
                bucketEntries: readScopeEntriesForView(scope, bucket),
                effectiveEntries: readScopeEntriesForView(scope, "effective"),
                scope: { kind: scope.kind, name: scope.name },
            };
        },
        async pluginSettingsSetBatch(request) {
            calls.pluginSettingsSetBatch.push(request);
            const bucket = request?.bucket ?? "device";
            const scope = request?.scope ?? { kind: "plugin", name: request?.pluginId ?? "" };
            const root = getBucketStore(bucket);
            const kindKey = scope.kind === "plugin" ? "plugins" : "global";
            if (!root[kindKey][scope.name]) {
                root[kindKey][scope.name] = {};
            }
            for (const entry of request?.entries ?? []) {
                if (entry?.remove === true || entry?.value === undefined || entry?.value === null) {
                    delete root[kindKey][scope.name][entry.key];
                } else {
                    root[kindKey][scope.name][entry.key] = JSON.parse(JSON.stringify(entry.value));
                }
            }
            return {
                bucket,
                bucketEntries: readScopeEntriesForView(scope, bucket),
                effectiveEntries: readScopeEntriesForView(scope, "effective"),
                scope: { kind: scope.kind, name: scope.name },
            };
        },
        async rebuildIndex() {
            calls.rebuildIndex.push(true);
            return buildStats();
        },
        async renameFolder(oldRelativePath, newName) {
            calls.renameFolder.push({ newName, oldRelativePath });
            return executeFakeFolderRename(entities, rawFiles, folders, oldRelativePath, newName);
        },
        resolvePluginAssetUrl(pluginId, assetPath) {
            return `mock-plugin://${pluginId}/${assetPath}`;
        },
        async revealFileInExplorer(relativePath) {
            calls.revealFileInExplorer.push(relativePath);
            if (!platformCapabilities.revealInExplorerSupported) {
                throw new Error("Revealing files in explorer is unsupported on this platform.");
            }
            return null;
        },
        async saveEntity(file, expectedRevision = null) {
            calls.saveEntity.push(JSON.parse(JSON.stringify(file)));
            calls.saveEntityRevisions.push(expectedRevision);
            const existing = entities.get(file.entity.id);
            if (!existing) {
                assertOccMatch(expectedRevision, null, `${file.entity.id}.nom`);
                throw createCodedError("entity_not_found", "Entity was not found.");
            }
            const currentRevision = existing.revision ?? computeFakeRevision(existing.rawNom);
            assertOccMatch(expectedRevision, currentRevision, existing.relativePath);
            recordHistorySnapshot(existing.relativePath, existing.rawNom, existing.file.entity.id);
            existing.file = JSON.parse(JSON.stringify(file));
            existing.rawNom = serializeFakeNom(existing.file);
            existing.revision = computeFakeRevision(
                `${existing.rawNom}\n${JSON.stringify(existing.file)}`
            );
            return buildResolvedDetail(existing);
        },
        async saveRawNom(entityId, rawSource, expectedRevision = null) {
            calls.saveRawNom.push({ entityId, expectedRevision, rawSource });
            const existing = entities.get(entityId);
            if (!existing) {
                assertOccMatch(expectedRevision, null, `${entityId}.nom`);
                throw createCodedError("entity_not_found", "Entity was not found.");
            }
            const currentRevision = existing.revision ?? computeFakeRevision(existing.rawNom);
            assertOccMatch(expectedRevision, currentRevision, existing.relativePath);
            const diagnostic = diagnoseFakeNom(rawSource);
            if (diagnostic !== null) {
                throw createCodedError(diagnostic.code, diagnostic.message);
            }
            existing.rawNom = rawSource;
            existing.revision = computeFakeRevision(existing.rawNom);
            return buildResolvedDetail(existing);
        },
        async saveRawNomFile(relativePath, rawSource, expectedRevision = null) {
            calls.saveRawNomFile.push({ expectedRevision, rawSource, relativePath });
            const diagnostic = diagnoseFakeNom(rawSource);
            let existingEntity = null;
            for (const entry of entities.values()) {
                if (entry.relativePath === relativePath) {
                    existingEntity = entry;
                    break;
                }
            }
            const existingInvalid = invalidNomFiles.get(relativePath) ?? null;
            const currentRevision = existingEntity
                ? (existingEntity.revision ?? computeFakeRevision(existingEntity.rawNom))
                : existingInvalid
                  ? (existingInvalid.revision ?? computeFakeRevision(existingInvalid.rawNom))
                  : null;
            assertOccMatch(expectedRevision, currentRevision, relativePath);
            if (diagnostic !== null) {
                if (existingEntity !== null) {
                    unindexedEntityBackups.set(relativePath, existingEntity);
                    entities.delete(existingEntity.file.entity.id);
                }
                const nextRevision = computeFakeRevision(rawSource);
                const invalidEntry = {
                    diagnostic,
                    fileName: relativePath.split("/").pop() ?? relativePath,
                    kind: "invalid_nom",
                    rawNom: rawSource,
                    relativePath,
                    revision: nextRevision,
                    sizeBytes: Buffer.byteLength(rawSource, "utf8"),
                    title: extractStemFromPath(relativePath),
                };
                invalidNomFiles.set(relativePath, invalidEntry);
                return {
                    diagnostic,
                    rawNom: rawSource,
                    relativePath,
                    revision: nextRevision,
                    stats: buildStats(),
                    status: "invalid",
                    title: invalidEntry.title,
                };
            }
            invalidNomFiles.delete(relativePath);
            const editorOptions = readScopeEntriesForView(
                { kind: "global", name: "editor" },
                "effective"
            );
            const shouldFormat = editorOptions.auto_format !== false;
            const tabWidth = normalizeTabWidth(editorOptions.tab_width);
            const persistedSource = shouldFormat
                ? formatRawNomText(rawSource, tabWidth)
                : rawSource;
            let targetEntity = existingEntity ?? unindexedEntityBackups.get(relativePath) ?? null;
            unindexedEntityBackups.delete(relativePath);
            const headerMatch = persistedSource.match(TOP_LEVEL_ENTITY_HEADER_PATTERN);
            const parsedDirective = headerMatch ? headerMatch[1] : "document";
            const parsedId = headerMatch ? headerMatch[2] : null;
            if (targetEntity === null) {
                const resolvedId = parsedId ?? makeDeterministicEntityId(createdCounter);
                createdCounter += 1;
                targetEntity = {
                    backlinks: [],
                    file: {
                        deleted: [],
                        entity: {
                            blocks: [
                                makeBlock("text", "rEc1", [
                                    { arguments: [{ kind: "quoted", value: "Recovered content" }], name: "body" },
                                ]),
                            ],
                            directive: parsedDirective,
                            fields: [
                                { arguments: [{ kind: "bare", value: "0.1.0" }], name: "doc_spec" },
                            ],
                            id: resolvedId,
                            modified: "2026-12-06T00:00:00Z",
                        },
                        nomVersion: "1.0.0",
                    },
                    outgoingLinks: [],
                    rawNom: persistedSource,
                    relativePath,
                    revision: computeFakeRevision(persistedSource),
                    rulesetErrors: [],
                    title: extractStemFromPath(relativePath),
                    validation: createValidValidationReport(parsedDirective),
                };
            } else {
                if (parsedId && parsedId !== targetEntity.file.entity.id) {
                    entities.delete(targetEntity.file.entity.id);
                    targetEntity.file.entity.id = parsedId;
                }
                targetEntity.rawNom = persistedSource;
                targetEntity.relativePath = relativePath;
                targetEntity.revision = computeFakeRevision(persistedSource);
                targetEntity.title = extractStemFromPath(relativePath);
            }
            entities.set(targetEntity.file.entity.id, targetEntity);
            return {
                detail: buildResolvedDetail(targetEntity),
                status: "valid",
            };
        },
        async saveRawTextFile(relativePath, content, expectedRevision = null) {
            calls.saveRawTextFile.push({ content, expectedRevision, relativePath });
            const existing = rawFiles.get(relativePath);
            if (!existing) {
                assertOccMatch(expectedRevision, null, relativePath);
                throw createCodedError("file_not_found", "File was not found.");
            }
            const currentRevision = existing.revision ?? computeFakeRevision(existing.content);
            assertOccMatch(expectedRevision, currentRevision, relativePath);
            existing.content = content;
            existing.revision = computeFakeRevision(content);
            existing.sizeBytes = Buffer.byteLength(content, "utf8");
            return JSON.parse(JSON.stringify(existing));
        },
        async settingsGet(request) {
            calls.settingsGet.push(request);
            const scope = request?.scope;
            const view = request?.view ?? "effective";
            const entries = readScopeEntriesForView(scope, view);
            if (typeof request?.key === "string" && request.key.length > 0) {
                return {
                    entries: {},
                    value: Object.hasOwn(entries, request.key) ? entries[request.key] : null,
                    view,
                };
            }
            return { entries, value: null, view };
        },
        async settingsRemove(request) {
            calls.settingsRemove.push(request);
            const bucket = request?.bucket ?? "device";
            const scope = request?.scope;
            const root = getBucketStore(bucket);
            const kindKey = scope?.kind === "plugin" ? "plugins" : "global";
            if (root[kindKey][scope?.name]) {
                delete root[kindKey][scope.name][request.key];
            }
            return {
                bucket,
                bucketEntries: readScopeEntriesForView(scope, bucket),
                effectiveEntries: readScopeEntriesForView(scope, "effective"),
                scope: { kind: scope.kind, name: scope.name },
            };
        },
        async settingsResetScope(request) {
            calls.settingsResetScope.push(request);
            const bucket = request?.bucket ?? "device";
            const scope = request?.scope;
            const root = getBucketStore(bucket);
            const kindKey = scope?.kind === "plugin" ? "plugins" : "global";
            delete root[kindKey][scope?.name];
            return {
                bucket,
                bucketEntries: {},
                effectiveEntries: readScopeEntriesForView(scope, "effective"),
                scope: { kind: scope.kind, name: scope.name },
            };
        },
        async settingsSet(request) {
            calls.settingsSet.push(request);
            const bucket = request?.bucket ?? "device";
            const scope = request?.scope ?? { kind: "global", name: "editor" };
            const root = getBucketStore(bucket);
            const kindKey = scope.kind === "plugin" ? "plugins" : "global";
            if (!root[kindKey][scope.name]) {
                root[kindKey][scope.name] = {};
            }
            root[kindKey][scope.name][request.key] = JSON.parse(JSON.stringify(request.value));
            return {
                bucket,
                bucketEntries: readScopeEntriesForView(scope, bucket),
                effectiveEntries: readScopeEntriesForView(scope, "effective"),
                scope: { kind: scope.kind, name: scope.name },
            };
        },
        async settingsSetBatch(request) {
            calls.settingsSetBatch.push(request);
            const bucket = request?.bucket ?? "device";
            const scope = request?.scope ?? { kind: "global", name: "editor" };
            const root = getBucketStore(bucket);
            const kindKey = scope.kind === "plugin" ? "plugins" : "global";
            if (!root[kindKey][scope.name]) {
                root[kindKey][scope.name] = {};
            }
            for (const entry of request?.entries ?? []) {
                if (entry?.remove === true || entry?.value === undefined || entry?.value === null) {
                    delete root[kindKey][scope.name][entry.key];
                } else {
                    root[kindKey][scope.name][entry.key] = JSON.parse(JSON.stringify(entry.value));
                }
            }
            return {
                bucket,
                bucketEntries: readScopeEntriesForView(scope, bucket),
                effectiveEntries: readScopeEntriesForView(scope, "effective"),
                scope: { kind: scope.kind, name: scope.name },
            };
        },
        async validateRawNom(rawSource, relativePath = null) {
            calls.validateRawNom.push({ rawSource, relativePath });
            const diagnostic = diagnoseFakeNom(rawSource);
            return {
                diagnostic,
                rulesetErrors: [],
                valid: diagnostic === null,
                validation:
                    diagnostic === null ? createValidValidationReport("document") : null,
            };
        },
        async beginChangeGroup(request) {
            calls.beginChangeGroup.push(request);
            const changeGroupId = `cg-${changeGroupSeq}`;
            changeGroupSeq += 1;
            return { changeGroupId };
        },
        async finishChangeGroup(changeGroupId) {
            calls.finishChangeGroup.push(changeGroupId);
            return { changeGroupId, status: "finished" };
        },
        async cancelChangeGroup(changeGroupId, reason = null) {
            calls.cancelChangeGroup.push({ changeGroupId, reason });
            return { changeGroupId, status: "cancelled" };
        },
        async createRawTextFile(relativePath, content) {
            calls.createRawTextFile.push({ content, relativePath });
            if (rawFiles.has(relativePath)) {
                throw createCodedError("file_already_exists", "File already exists.");
            }
            const fileName = relativePath.split("/").pop() ?? relativePath;
            const entry = {
                content: String(content ?? ""),
                fileName,
                kind: "raw_text",
                relativePath,
                revision: computeFakeRevision(String(content ?? "")),
                sizeBytes: Buffer.byteLength(String(content ?? ""), "utf8"),
            };
            rawFiles.set(relativePath, entry);
            recordAncestorFolders(folders, relativePath);
            return JSON.parse(JSON.stringify(entry));
        },
        async copyVaultFile(sourceRelativePath, targetRelativePath) {
            calls.copyVaultFile.push({ sourceRelativePath, targetRelativePath });
            for (const entityEntry of entities.values()) {
                if (entityEntry.relativePath !== sourceRelativePath) {
                    continue;
                }
                const nextId = makeDeterministicEntityId(createdCounter);
                createdCounter += 1;
                const clonedFile = JSON.parse(JSON.stringify(entityEntry.file));
                clonedFile.entity.id = nextId;
                const clonedRaw = serializeFakeNom(clonedFile);
                const nextDetail = {
                    backlinks: [],
                    file: clonedFile,
                    outgoingLinks: [],
                    rawNom: clonedRaw,
                    relativePath: targetRelativePath,
                    rulesetErrors: [],
                    title: extractStemFromPath(targetRelativePath),
                    validation: createValidValidationReport(clonedFile.entity.directive),
                };
                entities.set(nextId, nextDetail);
                recordAncestorFolders(folders, targetRelativePath);
                return {
                    entityId: nextId,
                    fileName: targetRelativePath.split("/").pop() ?? targetRelativePath,
                    isNom: true,
                    relativePath: targetRelativePath,
                    sizeBytes: clonedRaw.length,
                };
            }
            const rawEntry = rawFiles.get(sourceRelativePath);
            if (!rawEntry) {
                throw createCodedError("file_not_found", `Missing file ${sourceRelativePath}.`);
            }
            const fileName = targetRelativePath.split("/").pop() ?? targetRelativePath;
            const copiedRaw = {
                ...JSON.parse(JSON.stringify(rawEntry)),
                fileName,
                relativePath: targetRelativePath,
            };
            rawFiles.set(targetRelativePath, copiedRaw);
            recordAncestorFolders(folders, targetRelativePath);
            return {
                entityId: null,
                fileName,
                isNom: false,
                relativePath: targetRelativePath,
                sizeBytes: copiedRaw.sizeBytes,
            };
        },
        async deleteVaultFile(relativePath, expectedRevision = null) {
            calls.deleteVaultFile.push({ expectedRevision, relativePath });
            if (invalidNomFiles.has(relativePath)) {
                invalidNomFiles.delete(relativePath);
                return { deleted: true, relativePath };
            }
            if (rawFiles.has(relativePath)) {
                rawFiles.delete(relativePath);
                return { deleted: true, relativePath };
            }
            for (const [id, entry] of entities.entries()) {
                if (entry.relativePath === relativePath) {
                    entities.delete(id);
                    return { deleted: true, relativePath };
                }
            }
            throw createCodedError("file_not_found", `Missing file ${relativePath}.`);
        },
        async deleteFolder(relativePath, recursive = false) {
            calls.deleteFolder.push({ recursive, relativePath });
            const prefix = `${relativePath}/`;
            if (!folders.has(relativePath)) {
                throw createCodedError("folder_not_found", "Folder not found.");
            }
            const hasChildren =
                [...folders].some((f) => f.startsWith(prefix)) ||
                [...rawFiles.keys()].some((p) => p.startsWith(prefix)) ||
                [...invalidNomFiles.keys()].some((p) => p.startsWith(prefix)) ||
                [...entities.values()].some((e) => e.relativePath.startsWith(prefix));
            if (hasChildren && !recursive) {
                throw createCodedError("folder_not_empty", "Folder is not empty.");
            }
            for (const folder of [...folders]) {
                if (folder === relativePath || folder.startsWith(prefix)) {
                    folders.delete(folder);
                }
            }
            for (const rawPath of [...rawFiles.keys()]) {
                if (rawPath.startsWith(prefix)) {
                    rawFiles.delete(rawPath);
                }
            }
            for (const invalidPath of [...invalidNomFiles.keys()]) {
                if (invalidPath.startsWith(prefix)) {
                    invalidNomFiles.delete(invalidPath);
                }
            }
            for (const [id, entry] of [...entities.entries()]) {
                if (entry.relativePath.startsWith(prefix)) {
                    entities.delete(id);
                }
            }
            return { deleted: true, folders: [...folders].sort(), relativePath };
        },
        async moveFolder(oldRelativePath, newRelativePath) {
            calls.moveFolder.push({ newRelativePath, oldRelativePath });
            const nextPath = String(newRelativePath ?? "").trim().replace(/^\/+|\/+$/g, "");
            if (!nextPath || nextPath === oldRelativePath || nextPath.startsWith(`${oldRelativePath}/`)) {
                throw createCodedError("invalid_folder_move", "Cannot move a folder into itself.");
            }
            const nextFolders = new Set();
            for (const folder of folders) {
                nextFolders.add(rewriteFolderPrefix(folder, oldRelativePath, nextPath) ?? folder);
            }
            folders.clear();
            for (const f of nextFolders) {
                folders.add(f);
            }
            recordAncestorFolders(folders, nextPath);
            for (const entry of entities.values()) {
                const rewritten = rewriteFolderPrefix(entry.relativePath, oldRelativePath, nextPath);
                if (rewritten) {
                    entry.relativePath = rewritten;
                }
            }
            for (const [rawPath, entry] of [...rawFiles.entries()]) {
                const rewritten = rewriteFolderPrefix(rawPath, oldRelativePath, nextPath);
                if (rewritten) {
                    rawFiles.delete(rawPath);
                    rawFiles.set(rewritten, { ...entry, relativePath: rewritten });
                }
            }
            return {
                folders: [...folders].sort(),
                movedEntityCount: 0,
                newRelativePath: nextPath,
                oldRelativePath,
            };
        },
        async listDocumentHistory(query = {}) {
            calls.listDocumentHistory.push(query);
            let matched = [];
            if (query.relativePath) {
                matched = historyEntriesByPath.get(query.relativePath) ?? [];
            } else if (query.entityId) {
                for (const list of historyEntriesByPath.values()) {
                    for (const item of list) {
                        if (item.entityId === query.entityId) {
                            matched.push(item);
                        }
                    }
                }
            }
            const limit = Number.isFinite(query.limit) ? query.limit : 50;
            const entries = matched.slice(0, limit).map(({ rawContent: _raw, ...meta }) => meta);
            return { entries, hasMore: matched.length > limit, totalCount: matched.length };
        },
        async getHistorySnapshot(entryId) {
            calls.getHistorySnapshot.push(entryId);
            for (const list of historyEntriesByPath.values()) {
                const found = list.find((item) => item.entryId === entryId);
                if (found) {
                    return {
                        contentText: found.rawContent,
                        entry: { ...found, rawContent: undefined },
                        isUtf8: true,
                    };
                }
            }
            throw createCodedError("history_entry_not_found", "History snapshot not found.");
        },
        async restoreDocumentVersion(request) {
            calls.restoreDocumentVersion.push(request);
            for (const list of historyEntriesByPath.values()) {
                const found = list.find((item) => item.entryId === request.entryId);
                if (!found) {
                    continue;
                }
                const target = [...entities.values()].find(
                    (entry) => entry.relativePath === found.relativePath
                );
                if (target) {
                    recordHistorySnapshot(target.relativePath, target.rawNom, target.file.entity.id, "restore");
                    target.rawNom = found.rawContent;
                    target.revision = computeFakeRevision(target.rawNom);
                    return {
                        detail: buildResolvedDetail(target),
                        relativePath: target.relativePath,
                        revision: target.revision,
                    };
                }
                const rawTarget = rawFiles.get(found.relativePath);
                if (rawTarget) {
                    rawTarget.content = found.rawContent;
                    rawTarget.revision = computeFakeRevision(found.rawContent);
                    return {
                        relativePath: rawTarget.relativePath,
                        revision: rawTarget.revision,
                    };
                }
            }
            throw createCodedError("history_entry_not_found", "History snapshot not found.");
        },
        ...(transportOptions.enableEntityPatches
            ? {
                  async appendBlock(request) {
                      calls.appendBlock.push(JSON.parse(JSON.stringify(request)));
                      const existing = entities.get(request.entityId);
                      if (!existing) {
                          throw createCodedError("entity_not_found", "Entity not found.");
                      }
                      recordHistorySnapshot(existing.relativePath, existing.rawNom, request.entityId);
                      const appended = JSON.parse(JSON.stringify(request.block));
                      if (!appended.id) {
                          createdCounter += 1;
                          appended.id = `bL${String(createdCounter).padStart(2, "0")}`;
                      }
                      existing.file.entity.blocks.push(appended);
                      existing.rawNom = serializeFakeNom(existing.file);
                      existing.revision = computeFakeRevision(
                          `${existing.rawNom}\n${JSON.stringify(existing.file)}`
                      );
                      return { affectedBlock: appended, affectedBlockId: appended.id, revision: existing.revision };
                  },
                  async deleteBlock(request) {
                      calls.deleteBlock.push(JSON.parse(JSON.stringify(request)));
                      const existing = entities.get(request.entityId);
                      if (!existing) {
                          throw createCodedError("entity_not_found", "Entity not found.");
                      }
                      recordHistorySnapshot(existing.relativePath, existing.rawNom, request.entityId);
                      existing.file.entity.blocks = existing.file.entity.blocks.filter(
                          (b) => b.id !== request.blockId
                      );
                      existing.rawNom = serializeFakeNom(existing.file);
                      existing.revision = computeFakeRevision(
                          `${existing.rawNom}\n${JSON.stringify(existing.file)}`
                      );
                      return { affectedBlockId: request.blockId, revision: existing.revision };
                  },
                  async insertBlockAfter(request) {
                      calls.insertBlockAfter.push(JSON.parse(JSON.stringify(request)));
                      const existing = entities.get(request.entityId);
                      if (!existing) {
                          throw createCodedError("entity_not_found", "Entity not found.");
                      }
                      recordHistorySnapshot(existing.relativePath, existing.rawNom, request.entityId);
                      const idx = existing.file.entity.blocks.findIndex(
                          (b) => b.id === request.afterBlockId
                      );
                      const insertAt = idx === -1 ? existing.file.entity.blocks.length : idx + 1;
                      const inserted = JSON.parse(JSON.stringify(request.block));
                      if (!inserted.id) {
                          createdCounter += 1;
                          inserted.id = `bL${String(createdCounter).padStart(2, "0")}`;
                      }
                      existing.file.entity.blocks.splice(insertAt, 0, inserted);
                      existing.rawNom = serializeFakeNom(existing.file);
                      existing.revision = computeFakeRevision(
                          `${existing.rawNom}\n${JSON.stringify(existing.file)}`
                      );
                      return { affectedBlock: inserted, affectedBlockId: inserted.id, revision: existing.revision };
                  },
                  async moveBlock(request) {
                      calls.moveBlock.push(JSON.parse(JSON.stringify(request)));
                      const existing = entities.get(request.entityId);
                      if (!existing) {
                          throw createCodedError("entity_not_found", "Entity not found.");
                      }
                      recordHistorySnapshot(existing.relativePath, existing.rawNom, request.entityId);
                      const blocks = existing.file.entity.blocks;
                      const fromIndex = blocks.findIndex((b) => b.id === request.blockId);
                      const targetPosition = Number.isInteger(request.targetPosition)
                          ? request.targetPosition
                          : request.targetIndex;
                      if (fromIndex !== -1 && Number.isInteger(targetPosition)) {
                          const [moved] = blocks.splice(fromIndex, 1);
                          blocks.splice(targetPosition, 0, moved);
                      }
                      existing.rawNom = serializeFakeNom(existing.file);
                      existing.revision = computeFakeRevision(
                          `${existing.rawNom}\n${JSON.stringify(existing.file)}`
                      );
                      return { affectedBlockId: request.blockId, revision: existing.revision };
                  },
                  async removeEntityField(request) {
                      calls.removeEntityField.push(JSON.parse(JSON.stringify(request)));
                      const existing = entities.get(request.entityId);
                      if (!existing) {
                          throw createCodedError("entity_not_found", "Entity not found.");
                      }
                      recordHistorySnapshot(existing.relativePath, existing.rawNom, request.entityId);
                      const fieldName = request.field ?? request.fieldName;
                      existing.file.entity.fields = existing.file.entity.fields.filter(
                          (f) => f.name !== fieldName
                      );
                      existing.rawNom = serializeFakeNom(existing.file);
                      existing.revision = computeFakeRevision(
                          `${existing.rawNom}\n${JSON.stringify(existing.file)}`
                      );
                      return { affectedFieldName: fieldName, revision: existing.revision };
                  },
                  async setEntityField(request) {
                      calls.setEntityField.push(JSON.parse(JSON.stringify(request)));
                      const existing = entities.get(request.entityId);
                      if (!existing) {
                          throw createCodedError("entity_not_found", "Entity not found.");
                      }
                      recordHistorySnapshot(existing.relativePath, existing.rawNom, request.entityId);
                      const fieldName = request.field ?? request.fieldName;
                      const fieldValue = request.value ?? request.arguments ?? [];
                      const nextField = {
                          arguments: JSON.parse(JSON.stringify(fieldValue)),
                          name: fieldName,
                      };
                      const idx = existing.file.entity.fields.findIndex(
                          (f) => f.name === fieldName
                      );
                      if (idx === -1) {
                          existing.file.entity.fields.push(nextField);
                      } else {
                          existing.file.entity.fields[idx] = nextField;
                      }
                      existing.rawNom = serializeFakeNom(existing.file);
                      existing.revision = computeFakeRevision(
                          `${existing.rawNom}\n${JSON.stringify(existing.file)}`
                      );
                      return { affectedField: nextField, affectedFieldName: fieldName, revision: existing.revision };
                  },
                  async updateBlock(request) {
                      calls.updateBlock.push(JSON.parse(JSON.stringify(request)));
                      const existing = entities.get(request.entityId);
                      if (!existing) {
                          throw createCodedError("entity_not_found", "Entity not found.");
                      }
                      recordHistorySnapshot(existing.relativePath, existing.rawNom, request.entityId);
                      const idx = existing.file.entity.blocks.findIndex(
                          (b) => b.id === request.blockId
                      );
                      if (idx !== -1) {
                          const target = existing.file.entity.blocks[idx];
                          if (request.changes) {
                              if (request.changes.attributes && typeof request.changes.attributes === "object") {
                                  const nextAttrs = JSON.parse(JSON.stringify(request.changes.attributes));
                                  if (Object.keys(nextAttrs).length > 0) {
                                      target.attributes = nextAttrs;
                                  } else {
                                      delete target.attributes;
                                  }
                              }
                              if (Array.isArray(request.changes.children)) {
                                  target.children = JSON.parse(JSON.stringify(request.changes.children));
                              }
                              if (typeof request.changes.directive === "string" && request.changes.directive.length > 0) {
                                  target.directive = request.changes.directive;
                              }
                          } else if (request.block) {
                              existing.file.entity.blocks[idx] = JSON.parse(
                                  JSON.stringify(request.block)
                              );
                          }
                      }
                      existing.rawNom = serializeFakeNom(existing.file);
                      existing.revision = computeFakeRevision(
                          `${existing.rawNom}\n${JSON.stringify(existing.file)}`
                      );
                      return { affectedBlockId: request.blockId, revision: existing.revision };
                  },
              }
            : {}),
    };
}

/**
 * Mounts Stratomicon's App Shell with the `app-docs` core plugin pre-wired into `importPluginModule`
 * and synchronized `customElements` registry on `globalObject`.
 * @param {object} [options] Options forwarded to `frontend/app.js#mountApp`.
 * @returns {object}
 */
export function mountApp(options = {}) {
    if (options.documentObject && options.globalObject) {
        if (options.documentObject.customElements) {
            options.globalObject.customElements = options.documentObject.customElements;
        }
        if (!options.globalObject.HTMLElement) {
            options.globalObject.HTMLElement = MockElement;
        }
    }
    const extraModules = options.pluginModules ?? {};
    return mountShellApp({
        importPluginModule: async (url) => {
            if (
                typeof url === "string" &&
                (url.endsWith("/app-docs/ui/app-docs.js") ||
                    url.endsWith("/app-base/ui/app-base.js"))
            ) {
                return appDocsPluginModule;
            }
            if (typeof url === "string" && Object.hasOwn(extraModules, url)) {
                return extraModules[url];
            }
            return null;
        },
        ...options,
    });
}

/**
 * Expands `folderPath` (and every collapsed ancestor segment) inside a rendered Files tree container.
 * @param {Document | HTMLElement | null | undefined} rootNode Document, window element, or `#document-list`.
 * @param {string} folderPath Normalized relative folder path (for example `"projects/sub"`).
 */
export function expandFileTreeFolder(rootNode, folderPath) {
    if (!rootNode || typeof folderPath !== "string" || folderPath.length === 0) {
        return;
    }
    const tree =
        typeof /** @type {any} */ (rootNode).getElementById === "function"
            ? /** @type {Document} */ (rootNode).getElementById("document-list")
            : /** @type {HTMLElement} */ (rootNode);
    if (!tree || typeof tree.querySelector !== "function") {
        return;
    }
    const segments = folderPath.split("/").filter((segment) => segment.length > 0);
    let currentPath = "";
    for (const segment of segments) {
        currentPath = currentPath.length === 0 ? segment : `${currentPath}/${segment}`;
        const row = tree.querySelector(`.tree-folder-row[data-folder-path="${currentPath}"]`);
        if (row && row.classList?.contains("tree-folder-collapsed")) {
            row.dispatchEvent({ type: "click" });
        }
    }
}

/**
 * Constructs a `NomBlock` AST node helper for test fixtures.
 * @param {string} directive Block directive name.
 * @param {string} id Four-character Base62 block ID.
 * @param {Array<NomField>} fields Direct field records.
 * @returns {NomBlock}
 */
export function makeBlock(directive, id, fields = []) {
    return {
        children: fields.map((field) => ({
            arguments: field.arguments,
            kind: "field",
            name: field.name,
        })),
        directive,
        id,
        modified: null,
    };
}

/**
 * Appends backlinks emitted by a single source entity that reference `targetEntityId`.
 * @param {object} sourceEntry Source entity entry.
 * @param {string} targetEntityId Target entity identifier.
 * @param {Array<object>} backlinks Output accumulator.
 */
function appendMatchingBacklinks(sourceEntry, targetEntityId, backlinks) {
    for (const link of extractBlockLinks(sourceEntry.file.entity.blocks)) {
        if (link.targetEntityId === targetEntityId) {
            backlinks.push({
                label: link.label,
                linkKind: "inline",
                sourceBlockPath: link.sourceBlockPath,
                sourceEntityId: sourceEntry.file.entity.id,
                sourceField: link.sourceField,
                sourceRelativePath: sourceEntry.relativePath,
                sourceTitlePlain: extractStemFromPath(sourceEntry.relativePath),
            });
        }
    }
}

/**
 * Throws if another entity already occupies `newRelativePath` case-insensitively.
 * @param {Map<string, object>} entities Active entity store.
 * @param {string} entityId Moving entity identifier.
 * @param {string} newRelativePath Destination relative vault path.
 */
function assertUniqueMoveTarget(entities, entityId, newRelativePath) {
    const targetLower = newRelativePath.toLowerCase();
    for (const other of entities.values()) {
        if (other.file.entity.id !== entityId && other.relativePath.toLowerCase() === targetLower) {
            throw new Error("Target file path already exists in the vault.");
        }
    }
}

/**
 * Collects all field string values from one block AST node for interlink extraction.
 * @param {NomBlock} block Block AST node.
 * @returns {Array<{ fieldName: string, text: string }>}
 */
function collectBlockFieldTexts(block) {
    const entries = [];
    for (const field of getBlockDirectFields(block)) {
        for (const arg of field.arguments ?? []) {
            if (typeof arg?.value === "string" && arg.value.includes("[[")) {
                entries.push({ fieldName: field.name, text: arg.value });
            }
        }
    }
    return entries;
}

/**
 * Builds a clean conformant Layer 2 `ValidationReport` fixture.
 * @param {string} directive Entity directive name.
 * @returns {ValidationReport}
 */
function createValidValidationReport(directive) {
    const ruleId = directive === "template" ? "tPl1" : "dOc1";
    return {
        diagnostics: [],
        entityStatus: { kind: "matched", ruleId, rulesetId: "dOcRulE001" },
        hasErrors: false,
        isConformant: true,
        truncated: false,
    };
}

/**
 * Builds the default seeded Map of mock `.nom` entities (`NOM Base 1.0.0` ASTs).
 * @param {Array<object>} [extraEntities] Optional extra entity entries.
 * @returns {Map<string, object>}
 */
function createInitialEntities(extraEntities = []) {
    const welcomeFile = {
        deleted: [],
        entity: {
            blocks: [
                makeBlock("properties", "pRp1", [
                    { arguments: [{ kind: "quoted", value: "active" }], name: "status" },
                ]),
                makeBlock("text", "tXt1", [
                    { arguments: [{ kind: "quoted", value: "Initial body text." }], name: "body" },
                ]),
                makeBlock("list", "lSt1", [
                    {
                        arguments: [
                            { kind: "bare", value: "0" },
                            { kind: "bare", value: "unchecked" },
                            { kind: "quoted", value: "First step" },
                        ],
                        name: "item",
                    },
                ]),
            ],
            directive: "document",
            fields: [
                { arguments: [{ kind: "bare", value: "0.1.0" }], name: "doc_spec" },
                { arguments: [{ kind: "bare", value: TASK_TEMPLATE_ENTITY_ID }], name: "template" },
                { arguments: [{ kind: "quoted", value: "guide" }], name: "tags" },
            ],
            id: WELCOME_ENTITY_ID,
            modified: "2026-12-06T00:00:00Z",
        },
        nomVersion: "1.0.0",
    };

    const designFile = {
        deleted: [],
        entity: {
            blocks: [
                makeBlock("text", "dEs1", [
                    { arguments: [{ kind: "quoted", value: "Core details." }], name: "body" },
                ]),
            ],
            directive: "document",
            fields: [
                { arguments: [{ kind: "bare", value: "0.1.0" }], name: "doc_spec" },
                { arguments: [{ kind: "quoted", value: "core" }], name: "tags" },
            ],
            id: CORE_DESIGN_ENTITY_ID,
            modified: "2026-12-06T00:00:00Z",
        },
        nomVersion: "1.0.0",
    };

    const taskTemplateFile = {
        deleted: [],
        entity: {
            blocks: [
                makeBlock("properties", "tPr1", [
                    { arguments: [{ kind: "quoted", value: "open" }], name: "status" },
                ]),
                makeBlock("text", "tTx1", [
                    { arguments: [{ kind: "quoted", value: "Template body text." }], name: "body" },
                ]),
                makeBlock("list", "tLs1", [
                    {
                        arguments: [
                            { kind: "bare", value: "0" },
                            { kind: "bare", value: "unchecked" },
                            { kind: "quoted", value: "Template step" },
                        ],
                        name: "item",
                    },
                ]),
            ],
            directive: "template",
            fields: [
                { arguments: [{ kind: "bare", value: "0.1.0" }], name: "template_spec" },
                { arguments: [{ kind: "bare", value: "document" }], name: "target_entity" },
                {
                    arguments: [{ kind: "quoted", value: "Structured task checklist template." }],
                    name: "description",
                },
                { arguments: [{ kind: "quoted", value: "task" }], name: "tags" },
            ],
            id: TASK_TEMPLATE_ENTITY_ID,
            modified: "2026-12-06T00:00:00Z",
        },
        nomVersion: "1.0.0",
    };

    const map = new Map([
        [
            WELCOME_ENTITY_ID,
            {
                backlinks: [],
                file: welcomeFile,
                outgoingLinks: [],
                rawNom: serializeFakeNom(welcomeFile),
                relativePath: "Welcome to Stratomicon.nom",
                rulesetErrors: [],
                title: "Welcome to Stratomicon",
            },
        ],
        [
            CORE_DESIGN_ENTITY_ID,
            {
                backlinks: [],
                file: designFile,
                outgoingLinks: [],
                rawNom: serializeFakeNom(designFile),
                relativePath: "projects/Core architecture.nom",
                rulesetErrors: [],
                title: "Core architecture",
            },
        ],
        [
            TASK_TEMPLATE_ENTITY_ID,
            {
                backlinks: [],
                file: taskTemplateFile,
                outgoingLinks: [],
                rawNom: serializeFakeNom(taskTemplateFile),
                relativePath: "templates/Structured task.nom",
                rulesetErrors: [],
                title: "Structured task",
            },
        ],
    ]);

    for (const extra of extraEntities) {
        map.set(extra.file.entity.id, {
            backlinks: [],
            outgoingLinks: [],
            rawNom: extra.rawNom ?? serializeFakeNom(extra.file),
            rulesetErrors: extra.rulesetErrors ?? [],
            title: extra.title ?? extractStemFromPath(extra.relativePath),
            ...extra,
        });
    }
    return map;
}

/**
 * Builds the optional Map of non-`.nom` raw text and binary file fixtures.
 * @param {object} transportOptions Fixture toggles.
 * @returns {Map<string, object>}
 */
function createInitialRawFiles(transportOptions) {
    const rawFileEntries = [];
    if (transportOptions.includeRawTextFile) {
        rawFileEntries.push([
            "scratch/notes.txt",
            {
                content: "Plain note text",
                fileName: "notes.txt",
                kind: "raw_text",
                relativePath: "scratch/notes.txt",
                revision: computeFakeRevision("Plain note text"),
                sizeBytes: 15,
            },
        ]);
    }
    if (transportOptions.includeRootReadmeFile) {
        rawFileEntries.push([
            "README",
            {
                content: "Root readme file",
                fileName: "README",
                kind: "raw_text",
                relativePath: "README",
                revision: computeFakeRevision("Root readme file"),
                sizeBytes: 16,
            },
        ]);
    }
    if (transportOptions.includeBinaryFile) {
        rawFileEntries.push([
            "dumps/archive.bin",
            {
                detectedType: "Binary file (.bin)",
                fileName: "archive.bin",
                kind: "binary_unsupported",
                relativePath: "dumps/archive.bin",
                sizeBytes: 2048,
            },
        ]);
    }
    return new Map(rawFileEntries);
}

/**
 * Seeds optional pre-existing malformed `.nom` vault files for testing forced Raw mode on open.
 * @param {object} transportOptions Optional fixture entries.
 * @returns {Map<string, object>}
 */
function createInitialInvalidNomFiles(transportOptions) {
    const map = new Map();
    for (const item of transportOptions.invalidNomFiles ?? []) {
        const rawNom = String(item.rawNom ?? "");
        const relativePath = String(item.relativePath ?? "");
        const diagnostic =
            item.diagnostic ??
            diagnoseFakeNom(rawNom) ?? {
                code: "nom_unexpected_token",
                endColumn: Math.max(2, rawNom.split("\n")[0].length + 1),
                endLine: 1,
                endOffset: rawNom.split("\n")[0].length,
                message: "Unexpected token in .nom source. (line 1)",
                startColumn: 1,
                startLine: 1,
                startOffset: 0,
            };
        map.set(relativePath, {
            diagnostic,
            fileName: relativePath.split("/").pop() ?? relativePath,
            kind: "invalid_nom",
            rawNom,
            relativePath,
            revision: computeFakeRevision(rawNom),
            sizeBytes: Buffer.byteLength(rawNom, "utf8"),
            title: extractStemFromPath(relativePath),
        });
    }
    return map;
}

/**
 * Produces a realistic structured [`NomDiagnostic`] for fake transport `.nom` test fixtures.
 * @param {string} rawSource Candidate raw `.nom` text.
 * @returns {NomDiagnostic | null}
 */
function diagnoseFakeNom(rawSource) {
    const source = String(rawSource ?? "");
    const brokenIndex = source.indexOf("BROKEN_SYNTAX");
    if (brokenIndex !== -1) {
        const prefix = source.slice(0, brokenIndex);
        const lines = prefix.split("\n");
        const startLine = lines.length;
        const startColumn = lines[lines.length - 1].length + 1;
        const tokenLength = "BROKEN_SYNTAX".length;
        return {
            code: "nom_unexpected_token",
            endColumn: startColumn + tokenLength,
            endLine: startLine,
            endOffset: brokenIndex + tokenLength,
            message: `Entity syntax contains an unexpected token. (line ${startLine})`,
            startColumn,
            startLine,
            startOffset: brokenIndex,
        };
    }
    if (source.trim().length === 0 || !TOP_LEVEL_ENTITY_HEADER_PATTERN.test(source)) {
        const firstLineLength = source.split("\n")[0].length;
        return {
            code: "nom_expected_entity",
            endColumn: Math.max(2, firstLineLength + 1),
            endLine: 1,
            endOffset: firstLineLength,
            message: "Expected top-level NOM entity block. (line 1)",
            startColumn: 1,
            startLine: 1,
            startOffset: 0,
        };
    }
    return null;
}

/**
 * Builds an Error instance carrying a backend-compatible `code` property.
 * @param {string} code Machine-readable error code.
 * @param {string} message Sanitized Sentence-case message.
 * @returns {Error}
 */
function createCodedError(code, message) {
    const error = new Error(message);
    error.code = code;
    return error;
}

/**
 * Executes an in-memory vault folder rename with case-insensitive folder and file collision checks.
 * @param {Map<string, object>} entities Active entity store.
 * @param {Map<string, object>} rawFiles Active non-`.nom` file store.
 * @param {Set<string>} folders Known vault folder paths.
 * @param {string} oldRelativePath Source relative folder path.
 * @param {string} newName Replacement single folder segment name.
 * @returns {{ folders: Array<string>, movedEntityCount: number, newRelativePath: string, oldRelativePath: string }}
 */
function executeFakeFolderRename(entities, rawFiles, folders, oldRelativePath, newName) {
    const normalizedOld = String(oldRelativePath ?? "").trim().replace(/^\/+|\/+$/g, "");
    if (!normalizedOld || normalizedOld.includes("..")) {
        throw createCodedError(
            "invalid_relative_folder_path",
            "Folder path must be a safe relative vault path."
        );
    }
    if (!folders.has(normalizedOld)) {
        throw createCodedError("folder_not_found", "Requested vault folder was not found.");
    }
    const validation = validateVaultFolderName(newName);
    if (!validation.valid) {
        throw createCodedError(
            "invalid_folder_name",
            "Folder name must be a single valid folder name."
        );
    }
    const newRelativePath = buildRenamedVaultFolderPath(normalizedOld, validation.trimmed);
    if (newRelativePath === normalizedOld) {
        return {
            folders: [...folders].sort(),
            movedEntityCount: 0,
            newRelativePath,
            oldRelativePath: normalizedOld,
        };
    }

    assertNoFolderRenameCollision(entities, rawFiles, folders, normalizedOld, newRelativePath);

    const updatedFolders = [];
    for (const folder of folders) {
        updatedFolders.push(rewriteFolderPrefix(folder, normalizedOld, newRelativePath) ?? folder);
    }
    folders.clear();
    for (const folder of updatedFolders) {
        folders.add(folder);
    }

    let movedEntityCount = 0;
    for (const entityEntry of entities.values()) {
        const rewritten = rewriteFolderPrefix(
            entityEntry.relativePath,
            normalizedOld,
            newRelativePath
        );
        if (rewritten) {
            entityEntry.relativePath = rewritten;
            movedEntityCount += 1;
        }
    }

    const updatedRawEntries = [];
    for (const [relativePath, entry] of rawFiles.entries()) {
        const rewritten = rewriteFolderPrefix(relativePath, normalizedOld, newRelativePath);
        if (rewritten) {
            updatedRawEntries.push([rewritten, { ...entry, relativePath: rewritten }]);
        } else {
            updatedRawEntries.push([relativePath, entry]);
        }
    }
    rawFiles.clear();
    for (const [relativePath, entry] of updatedRawEntries) {
        rawFiles.set(relativePath, entry);
    }

    return {
        folders: [...folders].sort(),
        movedEntityCount,
        newRelativePath,
        oldRelativePath: normalizedOld,
    };
}

/**
 * Throws coded collision errors when `newRelativePath` matches an existing folder or file.
 * @param {Map<string, object>} entities Active entity store.
 * @param {Map<string, object>} rawFiles Active non-`.nom` file store.
 * @param {Set<string>} folders Known vault folder paths.
 * @param {string} oldRelativePath Source folder path being renamed.
 * @param {string} newRelativePath Proposed destination folder path.
 */
function assertNoFolderRenameCollision(
    entities,
    rawFiles,
    folders,
    oldRelativePath,
    newRelativePath
) {
    const oldLower = oldRelativePath.toLowerCase();
    const targetLower = newRelativePath.toLowerCase();
    if (oldLower === targetLower) {
        return;
    }
    for (const folder of folders) {
        if (folder.toLowerCase() === targetLower) {
            throw createCodedError(
                "folder_already_exists",
                "A folder with that name already exists in this location."
            );
        }
    }
    for (const entityEntry of entities.values()) {
        if (entityEntry.relativePath.toLowerCase() === targetLower) {
            throw createCodedError(
                "target_path_is_file",
                "A file with that name already exists in this location."
            );
        }
    }
    for (const rawPath of rawFiles.keys()) {
        if (rawPath.toLowerCase() === targetLower) {
            throw createCodedError(
                "target_path_is_file",
                "A file with that name already exists in this location."
            );
        }
    }
}

/**
 * Adds a relative folder path and all of its ancestor folders to `folders`.
 * @param {Set<string>} folders Folder registry set.
 * @param {string} folderPath Relative folder path.
 */
function recordFolderPathAndAncestors(folders, folderPath) {
    const normalized = String(folderPath ?? "").trim().replace(/^\/+|\/+$/g, "");
    if (!normalized) {
        return;
    }
    let prefix = "";
    for (const segment of normalized.split("/")) {
        prefix = prefix ? `${prefix}/${segment}` : segment;
        folders.add(prefix);
    }
}

/**
 * Executes an in-memory `.nom` or non-`.nom` vault file move or rename with collision validation.
 * @param {Map<string, object>} entities Active entity store.
 * @param {Map<string, object>} rawFiles Active non-`.nom` file store.
 * @param {Set<string>} folders Known vault folder paths.
 * @param {string} oldRelativePath Source vault-relative path.
 * @param {string} newRelativePath Destination vault-relative path.
 * @param {(entry: object) => object} buildResolvedDetail Entity detail resolver.
 * @returns {object}
 */
function executeFakeVaultFileMove(
    entities,
    rawFiles,
    folders,
    oldRelativePath,
    newRelativePath,
    buildResolvedDetail
) {
    for (const entityEntry of entities.values()) {
        if (entityEntry.relativePath !== oldRelativePath) {
            continue;
        }
        if (!newRelativePath.toLowerCase().endsWith(".nom")) {
            throw new Error("Entity path must end with .nom.");
        }
        assertUniqueMoveTarget(entities, entityEntry.file.entity.id, newRelativePath);
        entityEntry.relativePath = newRelativePath;
        entityEntry.title = extractStemFromPath(newRelativePath);
        recordAncestorFolders(folders, newRelativePath);
        const detail = buildResolvedDetail(entityEntry);
        return {
            entity: detail,
            entityId: entityEntry.file.entity.id,
            fileName: newRelativePath.split("/").pop(),
            isNom: true,
            newRelativePath,
            oldRelativePath,
            sizeBytes: entityEntry.rawNom.length,
        };
    }

    const rawEntry = rawFiles.get(oldRelativePath);
    if (!rawEntry) {
        throw new Error(`Vault file was not found: ${oldRelativePath}`);
    }
    if (newRelativePath.toLowerCase().endsWith(".nom")) {
        throw new Error("Non-.nom files cannot be renamed to .nom.");
    }
    const targetLower = newRelativePath.toLowerCase();
    for (const existingPath of rawFiles.keys()) {
        if (existingPath !== oldRelativePath && existingPath.toLowerCase() === targetLower) {
            throw new Error("Target file path already exists in the vault.");
        }
    }
    rawFiles.delete(oldRelativePath);
    const nextFileName = newRelativePath.split("/").pop();
    const updatedRaw = {
        ...rawEntry,
        fileName: nextFileName,
        relativePath: newRelativePath,
    };
    rawFiles.set(newRelativePath, updatedRaw);
    recordAncestorFolders(folders, newRelativePath);
    return {
        entity: null,
        entityId: null,
        fileName: nextFileName,
        isNom: false,
        newRelativePath,
        oldRelativePath,
        sizeBytes: updatedRaw.sizeBytes,
    };
}

/**
 * Extracts all canonical `[[<entityId>[:<blockPath>][|<label>]]]` interlinks across an entity's blocks.
 * @param {Array<NomBlock>} blocks Entity Top-Level Blocks.
 * @returns {Array<object>}
 */
function extractBlockLinks(blocks) {
    const links = [];
    for (const block of blocks ?? []) {
        extractLinksFromFieldEntries(collectBlockFieldTexts(block), block, links);
    }
    return links;
}

/**
 * Appends parsed interlink records from field text entries belonging to one block.
 * @param {Array<{ fieldName: string, text: string }>} fieldEntries Field text entries to scan.
 * @param {NomBlock} block Source block AST node.
 * @param {Array<object>} links Output accumulator.
 */
function extractLinksFromFieldEntries(fieldEntries, block, links) {
    for (const entry of fieldEntries) {
        scanInterlinksInText(entry.text, entry.fieldName, block, links);
    }
}

/**
 * Derives the filename stem from a vault-relative `.nom` path.
 * @param {string} relativePath Vault-relative path.
 * @returns {string}
 */
function extractStemFromPath(relativePath) {
    const base = String(relativePath ?? "").split("/").pop() ?? "";
    return base.toLowerCase().endsWith(".nom") ? base.slice(0, -4) : base;
}

/**
 * Allocates a deterministic valid 10-char Base62 entity ID for fake `createEntity` fixtures.
 * @param {number} counter Monotonic creation counter.
 * @returns {string}
 */
function makeDeterministicEntityId(counter) {
    const encoded = String(counter).padStart(4, "0");
    const suffix = BASE62_ALPHABET[counter % BASE62_ALPHABET.length];
    return `nEwEn${encoded}${suffix}`.slice(0, 10);
}

/**
 * Adds all ancestor folder paths for a vault-relative file path to the folder set.
 * @param {Set<string>} folders Folder registry set.
 * @param {string} relativePath Vault-relative file path.
 */
function recordAncestorFolders(folders, relativePath) {
    const segments = relativePath.split("/");
    let folderPrefix = "";
    for (let i = 0; i < segments.length - 1; i += 1) {
        folderPrefix = folderPrefix ? `${folderPrefix}/${segments[i]}` : segments[i];
        folders.add(folderPrefix);
    }
}

/**
 * Resolves incoming backlinks targeting `targetEntityId` across all entities.
 * @param {Map<string, object>} entities Active entity store.
 * @param {string} targetEntityId Target entity identifier.
 * @returns {Array<object>}
 */
function resolveBacklinks(entities, targetEntityId) {
    const backlinks = [];
    for (const other of entities.values()) {
        if (other.file.entity.id === targetEntityId) {
            continue;
        }
        appendMatchingBacklinks(other, targetEntityId, backlinks);
    }
    return backlinks;
}

/**
 * Resolves outgoing links from an entity's blocks against the active entity store.
 * @param {Map<string, object>} entities Active entity store.
 * @param {Array<NomBlock>} blocks Source entity blocks.
 * @returns {Array<object>}
 */
function resolveOutgoingLinks(entities, blocks) {
    return extractBlockLinks(blocks).map((link) => {
        const target = entities.get(link.targetEntityId) ?? null;
        return {
            ...link,
            linkKind: "inline",
            targetRelativePath: target ? target.relativePath : null,
            targetTitlePlain: target ? extractStemFromPath(target.relativePath) : null,
        };
    });
}

/**
 * Scans a single text string for canonical `NOM-ADDR-001` interlinks and appends records to `links`.
 * @param {string} text Raw text string.
 * @param {string} fieldName Source field name.
 * @param {NomBlock} block Source block AST node.
 * @param {Array<object>} links Output accumulator.
 */
function scanInterlinksInText(text, fieldName, block, links) {
    INTERLINK_PATTERN.lastIndex = 0;
    let match = INTERLINK_PATTERN.exec(text);
    while (match !== null) {
        links.push({
            label: match[3] ?? null,
            sourceBlockPath: block.id ?? null,
            sourceField: fieldName,
            targetBlockPath: match[2] ?? null,
            targetEntityId: match[1],
        });
        match = INTERLINK_PATTERN.exec(text);
    }
}

/**
 * Serializes a minimal canonical `NOM 1.0.0` string for fake transport `rawNom` fixtures.
 * @param {NomFile} file Layer 1 `NomFile` AST.
 * @returns {string}
 */
function serializeFakeNom(file) {
    const lines = [
        `NOM ${file.nomVersion ?? "1.0.0"}`,
        "",
        `${file.entity.directive} ${file.entity.id} {`,
    ];
    for (const field of file.entity.fields ?? []) {
        const args = (field.arguments ?? [])
            .map((arg) => (arg.kind === "quoted" ? JSON.stringify(arg.value) : arg.value))
            .join(" ");
        lines.push(`    ${field.name} ${args}`);
    }
    lines.push("}");
    return `${lines.join("\n")}\n`;
}
