// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Zero-dependency `NOM Base 1.0.0` subset parser and disk loader for `plugin.nom` (`plugin_spec 0.5.0`)
 * and `rulesets/*.nom` (`ruleset_spec 0.5.0`), producing authoritative `PluginDescriptor` and
 * `ActiveSchema` objects directly from a plugin directory so tests immediately catch manifest drift.
 */

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const ALLOWED_CANONICAL_TOP_DIRS = new Set(["assets", "rulesets", "seeds", "ui", "vendor", "views"]);
const EXPECTED_PLUGIN_SPEC = "0.5.0";
const HOST_PRIVILEGED_PERMISSIONS = new Set([
    "clipboard:read",
    "clipboard:write",
    "network:external",
    "os:launch",
    "secrets:read",
    "secrets:write",
    "system_devices:manage",
    "system_devices:read",
    "system_fs:read",
    "system_fs:trash",
    "system_fs:write",
]);
const MAX_MANIFEST_BYTES = 262_144;
const MAX_RULESET_BYTES = 262_144;
const PLUGIN_PACKAGE_HASH_DOMAIN = "stratomicon-plugin-sha256-v1\n";
const SAFE_REL_SEGMENT_PATTERN = /^[A-Za-z0-9._-]+$/;
const VALID_STORAGE_BUCKETS = new Set(["device", "vault_local", "vault_shared"]);

/**
 * Loads `plugin.nom`, declared `rulesets/*.nom`, canonical package SHA-256, and verified runtime
 * asset readers directly from `pluginDir`.
 * @param {string} pluginDir Path to an unpacked Stratomicon plugin directory containing `plugin.nom`.
 * @param {{
 *   approvedHostPermissions?: ReadonlyArray<string>,
 *   devMode?: boolean,
 *   devTrustActive?: boolean,
 *   enabled?: boolean,
 *   wasmApproved?: boolean,
 * }} [options] Optional host-policy overlays for test simulation.
 * @returns {{
 *   descriptor: Record<string, any>,
 *   pluginDir: string,
 *   rawManifest: string,
 *   readAssetText: (relativePath: string) => string,
 *   rulesetFiles: Array<{ path: string, rawNom: string }>,
 *   schema: { blockRules: Array<Record<string, any>>, entityRules: Array<Record<string, any>>, rulesets: Array<Record<string, any>> },
 * }}
 */
export function loadPluginDescriptorFromDir(pluginDir, options = {}) {
    if (typeof pluginDir !== "string" || pluginDir.trim().length === 0) {
        throw new Error("loadPluginDescriptorFromDir requires a non-empty pluginDir path.");
    }
    const resolvedRoot = path.resolve(pluginDir);
    const rootStat = fs.lstatSync(resolvedRoot);
    if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
        throw new Error(`Plugin root must be a real non-symlink directory: ${resolvedRoot}`);
    }
    const manifestPath = path.join(resolvedRoot, "plugin.nom");
    const manifestStat = fs.lstatSync(manifestPath);
    if (manifestStat.isSymbolicLink() || !manifestStat.isFile()) {
        throw new Error(`Missing or symlinked plugin.nom at: ${manifestPath}`);
    }
    if (manifestStat.size > MAX_MANIFEST_BYTES) {
        throw new Error(`plugin.nom exceeds MAX_MANIFEST_BYTES (${MAX_MANIFEST_BYTES}).`);
    }

    const rawManifest = fs.readFileSync(manifestPath, "utf8");
    const parsedManifest = parsePluginManifestNom(rawManifest);

    // Verify every declared runtime asset path exists on disk inside pluginDir without symlinks.
    const declaredPaths = [];
    if (parsedManifest.ui?.entry) {
        declaredPaths.push(parsedManifest.ui.entry);
    }
    if (parsedManifest.ui?.styles) {
        declaredPaths.push(parsedManifest.ui.styles);
    }
    for (const slot of parsedManifest.uiSlots) {
        if (slot.entry) {
            declaredPaths.push(slot.entry);
        }
        if (slot.styles) {
            declaredPaths.push(slot.styles);
        }
    }
    for (const rs of parsedManifest.rulesets) {
        declaredPaths.push(rs.path);
    }
    for (const vf of parsedManifest.views) {
        declaredPaths.push(vf.path);
    }
    if (parsedManifest.wasm?.entry) {
        declaredPaths.push(parsedManifest.wasm.entry);
    }
    for (const relPath of declaredPaths) {
        assertContainedRegularFile(resolvedRoot, relPath);
    }

    /** @type {Array<{ path: string, rawNom: string }>} */
    const rulesetFiles = [];
    const schema = {
        blockRules: /** @type {Array<Record<string, any>>} */ ([]),
        entityRules: /** @type {Array<Record<string, any>>} */ ([]),
        rulesets: /** @type {Array<Record<string, any>>} */ ([]),
        subBlockRules: /** @type {Array<Record<string, any>>} */ ([]),
    };
    for (const rulesetDecl of parsedManifest.rulesets) {
        const fullPath = assertContainedRegularFile(resolvedRoot, rulesetDecl.path);
        const stat = fs.lstatSync(fullPath);
        if (stat.size > MAX_RULESET_BYTES) {
            throw new Error(`Ruleset exceeds MAX_RULESET_BYTES: ${rulesetDecl.path}`);
        }
        const rawNom = fs.readFileSync(fullPath, "utf8");
        rulesetFiles.push({ path: rulesetDecl.path, rawNom });
        const parsedRuleset = parseRulesetNom(rawNom, parsedManifest.id, parsedManifest.origin);
        schema.rulesets.push(parsedRuleset.meta);
        schema.entityRules.push(...parsedRuleset.entityRules);
        schema.blockRules.push(...parsedRuleset.blockRules);
    }

    const packageSha256 = computeCanonicalRuntimeSha256(
        resolvedRoot,
        parsedManifest.wasm?.entry ?? null
    );
    const declaredHostPermissions = parsedManifest.permissions.filter((perm) =>
        HOST_PRIVILEGED_PERMISSIONS.has(perm)
    );
    const isCore = parsedManifest.origin === "core";
    const approvedHostPermissions = isCore
        ? [...declaredHostPermissions]
        : Array.isArray(options.approvedHostPermissions)
          ? options.approvedHostPermissions.filter((perm) => declaredHostPermissions.includes(perm))
          : [];
    const enabled = options.enabled !== false;
    const wasmDeclared = Boolean(parsedManifest.wasm && parsedManifest.wasm.mode !== "none");
    const wasmApproved = isCore ? wasmDeclared : Boolean(options.wasmApproved);

    const descriptor = {
        active: enabled,
        approvedHostPermissions,
        blockHandlers: parsedManifest.blockHandlers,
        configSections: parsedManifest.configSections,
        description: parsedManifest.description,
        devMode: Boolean(options.devMode),
        devTrustActive: Boolean(options.devTrustActive),
        enabled,
        entityHandlers: parsedManifest.entityHandlers,
        fileHandlers: parsedManifest.fileHandlers,
        globalReadDomains: parsedManifest.globalReadDomains,
        globalWriteDomains: parsedManifest.globalWriteDomains,
        hasUi: Boolean(
            parsedManifest.ui ||
                parsedManifest.uiSlots.some((slot) => Boolean(slot.entry)) ||
                parsedManifest.entityHandlers.length > 0 ||
                parsedManifest.blockHandlers.length > 0 ||
                parsedManifest.linkHandlers.length > 0
        ),
        hostPermissionsDeclared: declaredHostPermissions,
        id: parsedManifest.id,
        linkHandlers: parsedManifest.linkHandlers,
        name: parsedManifest.name,
        origin: parsedManifest.origin,
        packageFormat: "directory",
        packageSha256,
        permissions: parsedManifest.permissions,
        required: parsedManifest.required,
        requires: parsedManifest.requires,
        rulesets: parsedManifest.rulesets,
        status: enabled ? "active" : "disabled",
        syncRules: parsedManifest.syncRules,
        thumbnailProviders: parsedManifest.thumbnailProviders,
        ui: parsedManifest.ui,
        uiSlots: parsedManifest.uiSlots,
        version: parsedManifest.version,
        views: parsedManifest.views,
        wasmApproved,
        wasmDeclared,
        wasmEnabled: wasmDeclared && wasmApproved,
        wasmMode: parsedManifest.wasm?.mode ?? "none",
    };

    const readAssetText = (relativePath) => {
        const normalized = normalizeRelativePluginPath(relativePath);
        const fullPath = assertContainedRegularFile(resolvedRoot, normalized);
        return fs.readFileSync(fullPath, "utf8");
    };

    return Object.freeze({
        descriptor,
        pluginDir: resolvedRoot,
        rawManifest,
        readAssetText,
        rulesetFiles,
        schema,
    });
}

function assertContainedRegularFile(rootDir, relativePath) {
    const normalized = normalizeRelativePluginPath(relativePath);
    const segments = normalized.split("/");
    let current = rootDir;
    for (let index = 0; index < segments.length; index += 1) {
        current = path.join(current, segments[index]);
        if (!fs.existsSync(current)) {
            throw new Error(`Declared plugin runtime path does not exist: ${normalized}`);
        }
        const stat = fs.lstatSync(current);
        if (stat.isSymbolicLink()) {
            throw new Error(`Symlinked plugin runtime path is forbidden: ${normalized}`);
        }
        if (index < segments.length - 1 && !stat.isDirectory()) {
            throw new Error(`Expected directory segment in plugin path: ${normalized}`);
        }
        if (index === segments.length - 1 && !stat.isFile()) {
            throw new Error(`Declared plugin runtime path is not a regular file: ${normalized}`);
        }
    }
    return current;
}

function computeCanonicalRuntimeSha256(rootDir, declaredWasmEntry) {
    /** @type {Array<string>} */
    const relPaths = ["plugin.nom"];
    const walkDir = (dirPath, relPrefix) => {
        const entries = fs.readdirSync(dirPath, { withFileTypes: true });
        entries.sort((left, right) => left.name.localeCompare(right.name));
        for (const entry of entries) {
            if (entry.name.startsWith(".") || entry.isSymbolicLink()) {
                continue;
            }
            const childRel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
            const childFull = path.join(dirPath, entry.name);
            const stat = fs.lstatSync(childFull);
            if (stat.isSymbolicLink()) {
                continue;
            }
            if (stat.isDirectory()) {
                walkDir(childFull, childRel);
            } else if (stat.isFile()) {
                relPaths.push(childRel);
            }
        }
    };
    for (const topDir of [...ALLOWED_CANONICAL_TOP_DIRS].sort()) {
        const fullTop = path.join(rootDir, topDir);
        if (fs.existsSync(fullTop)) {
            const stat = fs.lstatSync(fullTop);
            if (!stat.isSymbolicLink() && stat.isDirectory()) {
                walkDir(fullTop, topDir);
            }
        }
    }
    if (declaredWasmEntry) {
        const normalizedWasm = normalizeRelativePluginPath(declaredWasmEntry);
        if (!relPaths.includes(normalizedWasm)) {
            relPaths.push(normalizedWasm);
        }
    }
    relPaths.sort((left, right) => (left < right ? -1 : left > right ? 1 : 0));

    const hasher = crypto.createHash("sha256");
    hasher.update(PLUGIN_PACKAGE_HASH_DOMAIN);
    for (const rel of relPaths) {
        const bytes = fs.readFileSync(path.join(rootDir, ...rel.split("/")));
        hasher.update(rel, "utf8");
        hasher.update("\0");
        const lenBuf = Buffer.alloc(8);
        lenBuf.writeBigUInt64BE(BigInt(bytes.length), 0);
        hasher.update(lenBuf);
        hasher.update(bytes);
    }
    return hasher.digest("hex");
}

function normalizeRelativePluginPath(rawPath) {
    if (typeof rawPath !== "string" || rawPath.trim().length === 0) {
        throw new Error("Plugin relative path must be a non-empty string.");
    }
    const cleaned = rawPath.replace(/\\/g, "/");
    if (cleaned.startsWith("/") || cleaned.endsWith("/")) {
        throw new Error(`Invalid plugin relative path: ${rawPath}`);
    }
    const segments = cleaned.split("/");
    for (const segment of segments) {
        if (
            segment.length === 0 ||
            segment === "." ||
            segment === ".." ||
            segment.startsWith(".") ||
            !SAFE_REL_SEGMENT_PATTERN.test(segment)
        ) {
            throw new Error(`Invalid plugin path segment in: ${rawPath}`);
        }
    }
    return segments.join("/");
}

/**
 * Minimal recursive descent `NOM Base 1.0.0` block & field parser.
 * @param {string} rawNom Raw `.nom` document text.
 * @returns {Array<{ directive: string, tokens: Array<string>, fields: Map<string, Array<Array<string>>>, blocks: Array<any> }>}
 */
function parseNomBlocks(rawNom) {
    const normalized = rawNom.replace(/\r\n/g, "\n");
    const lines = normalized.split("\n");
    const firstNonEmpty = lines.find((line) => line.trim().length > 0 && !line.trim().startsWith("#"));
    if (!firstNonEmpty || firstNonEmpty.trim() !== "NOM 1.0.0") {
        throw new Error("Missing required 'NOM 1.0.0' file header.");
    }

    /** @type {Array<any>} */
    const stack = [{ blocks: [], directive: "__root__", fields: new Map(), tokens: [] }];
    for (const rawLine of lines) {
        const trimmed = rawLine.trim();
        if (trimmed.length === 0 || trimmed.startsWith("#") || trimmed === "NOM 1.0.0") {
            continue;
        }
        if (trimmed === "}") {
            if (stack.length <= 1) {
                throw new Error("Unexpected closing '}' in .nom document.");
            }
            stack.pop();
            continue;
        }
        const opensBlock = trimmed.endsWith("{");
        const content = opensBlock ? trimmed.slice(0, -1).trim() : trimmed;
        const tokens = tokenizeNomLine(content);
        if (tokens.length === 0) {
            continue;
        }
        const current = stack[stack.length - 1];
        if (opensBlock) {
            const node = {
                blocks: [],
                directive: tokens[0],
                fields: new Map(),
                tokens: tokens.slice(1),
            };
            current.blocks.push(node);
            stack.push(node);
        } else {
            const fieldName = tokens[0];
            const values = tokens.slice(1);
            if (!current.fields.has(fieldName)) {
                current.fields.set(fieldName, []);
            }
            current.fields.get(fieldName).push(values);
        }
    }
    if (stack.length !== 1) {
        throw new Error("Unclosed '{' block in .nom document.");
    }
    return stack[0].blocks;
}

function parsePluginManifestNom(rawManifest) {
    const roots = parseNomBlocks(rawManifest);
    const pluginBlock = roots.find((block) => block.directive === "plugin");
    if (!pluginBlock) {
        throw new Error("plugin.nom must contain a top-level 'plugin' entity block.");
    }
    const specVersion = firstFieldScalar(pluginBlock, "plugin_spec");
    if (specVersion !== EXPECTED_PLUGIN_SPEC) {
        throw new Error(
            `plugin.nom declares plugin_spec '${specVersion ?? ""}', expected '${EXPECTED_PLUGIN_SPEC}'.`
        );
    }
    const id = firstFieldScalar(pluginBlock, "id");
    const name = firstFieldScalar(pluginBlock, "name");
    const version = firstFieldScalar(pluginBlock, "version");
    const origin = firstFieldScalar(pluginBlock, "origin");
    if (!id || !name || !version || (origin !== "core" && origin !== "external")) {
        throw new Error("plugin.nom is missing required id, name, version, or valid origin field.");
    }

    if (pluginBlock.fields.has("config_modules")) {
        throw new Error(
            "plugin.nom uses removed field 'config_modules'; use 'global_read_domains' and 'global_write_domains'."
        );
    }
    const description = firstFieldScalar(pluginBlock, "description") ?? "";
    const required = firstFieldScalar(pluginBlock, "required") === "true";
    const permissions = flattenFieldValues(pluginBlock, "permissions");
    const requires = flattenFieldValues(pluginBlock, "requires");
    const globalReadDomains = flattenFieldValues(pluginBlock, "global_read_domains");
    const globalWriteDomains = flattenFieldValues(pluginBlock, "global_write_domains");

    let ui = null;
    let wasm = null;
    const uiSlots = [];
    const rulesets = [];
    const views = [];
    const configSections = [];
    const entityHandlers = [];
    const blockHandlers = [];
    const fileHandlers = [];
    const linkHandlers = [];
    const thumbnailProviders = [];
    const syncRules = [];

    for (const block of pluginBlock.blocks) {
        switch (block.directive) {
            case "ui":
                ui = {
                    entry: firstFieldScalar(block, "entry") ?? null,
                    styles: firstFieldScalar(block, "styles") ?? null,
                    tagName: firstFieldScalar(block, "tag_name") ?? null,
                };
                break;
            case "ui_slot": {
                const slotId = firstFieldScalar(block, "id");
                const region = firstFieldScalar(block, "region");
                if (!slotId || !region) {
                    throw new Error("ui_slot block requires 'id' and 'region' fields.");
                }
                uiSlots.push({
                    capabilities: flattenFieldValues(block, "capabilities"),
                    entry: firstFieldScalar(block, "entry") ?? null,
                    icon: firstFieldScalar(block, "icon") ?? null,
                    id: slotId,
                    minHeight: parseOptionalInt(firstFieldScalar(block, "min_height"), 220),
                    minWidth: parseOptionalInt(firstFieldScalar(block, "min_width"), 280),
                    order: parseOptionalInt(firstFieldScalar(block, "order"), 100),
                    placement: firstFieldScalar(block, "placement") ?? "top",
                    region,
                    styles: firstFieldScalar(block, "styles") ?? null,
                    title: firstFieldScalar(block, "title") ?? slotId,
                    windowMode:
                        firstFieldScalar(block, "window_mode") ??
                        (region === "window" ? "multi" : null),
                });
                break;
            }
            case "ruleset_file": {
                const rel = firstFieldScalar(block, "path");
                if (rel) {
                    rulesets.push({ path: rel });
                }
                break;
            }
            case "view_file": {
                const rel = firstFieldScalar(block, "path");
                if (rel) {
                    views.push({ path: rel });
                }
                break;
            }
            case "config_section": {
                if (block.fields.has("tier_policy")) {
                    throw new Error(
                        "config_section uses removed field 'tier_policy'; use 'storage_bucket'."
                    );
                }
                const section = firstFieldScalar(block, "section");
                if (section) {
                    const rawOrder = firstFieldScalar(block, "settings_order");
                    const parsedOrder =
                        rawOrder !== null && /^\d+$/.test(rawOrder)
                            ? Number.parseInt(rawOrder, 10)
                            : null;
                    const rawBucket = firstFieldScalar(block, "storage_bucket") ?? "device";
                    if (!VALID_STORAGE_BUCKETS.has(rawBucket)) {
                        throw new Error(
                            `config_section '${section}' declares invalid storage_bucket '${rawBucket}'.`
                        );
                    }
                    configSections.push({
                        autoForm: firstFieldScalar(block, "auto_form") === "true",
                        description: firstFieldScalar(block, "description") ?? null,
                        section,
                        settingsOrder: parsedOrder,
                        settingsTitle: firstFieldScalar(block, "settings_title") ?? null,
                        storageBucket: rawBucket,
                    });
                }
                break;
            }
            case "entity_handler":
                entityHandlers.push({
                    directive: firstFieldScalar(block, "directive") ?? "",
                    priority: parseOptionalInt(firstFieldScalar(block, "priority"), 100),
                    tagName: firstFieldScalar(block, "tag_name") ?? null,
                });
                break;
            case "block_handler": {
                const appliesTo = flattenFieldValues(block, "applies_to");
                blockHandlers.push({
                    appliesTo: appliesTo.length > 0 ? appliesTo : ["*"],
                    directive: firstFieldScalar(block, "directive") ?? "",
                    priority: parseOptionalInt(firstFieldScalar(block, "priority"), 100),
                    tagName: firstFieldScalar(block, "tag_name") ?? null,
                });
                break;
            }
            case "file_handler":
                fileHandlers.push({
                    extensions: flattenFieldValues(block, "extensions").map((entry) =>
                        entry.toLowerCase()
                    ),
                    mimeTypes: flattenFieldValues(block, "mime_types").map((entry) =>
                        entry.toLowerCase()
                    ),
                    mode: firstFieldScalar(block, "mode") ?? "view",
                    priority: parseOptionalInt(firstFieldScalar(block, "priority"), 100),
                    windowSlot: firstFieldScalar(block, "window_slot") ?? null,
                });
                break;
            case "link_handler":
                linkHandlers.push({
                    priority: parseOptionalInt(firstFieldScalar(block, "priority"), 100),
                    schemes: flattenFieldValues(block, "schemes"),
                    targets: flattenFieldValues(block, "targets"),
                    windowSlot: firstFieldScalar(block, "window_slot") ?? null,
                });
                break;
            case "thumbnail_provider":
                thumbnailProviders.push({
                    extensions: flattenFieldValues(block, "extensions"),
                    mimeTypes: flattenFieldValues(block, "mime_types"),
                    priority: parseOptionalInt(firstFieldScalar(block, "priority"), 100),
                    supportsSystemFiles: firstFieldScalar(block, "supports_system_files") === "true",
                });
                break;
            case "sync_rule":
                syncRules.push({
                    extensions: flattenFieldValues(block, "extensions"),
                    strategy: firstFieldScalar(block, "strategy") ?? "binary_atomic",
                });
                break;
            case "wasm": {
                const wasmPath =
                    firstFieldScalar(block, "path") ?? firstFieldScalar(block, "entry") ?? null;
                wasm = {
                    entry: wasmPath,
                    mode: firstFieldScalar(block, "mode") ?? "optional",
                    path: wasmPath,
                };
                break;
            }
            default:
                break;
        }
    }

    return {
        blockHandlers,
        configSections,
        description,
        entityHandlers,
        fileHandlers,
        globalReadDomains,
        globalWriteDomains,
        id,
        linkHandlers,
        name,
        origin,
        permissions,
        required,
        requires,
        rulesets,
        syncRules,
        thumbnailProviders,
        ui,
        uiSlots,
        version,
        views,
        wasm,
    };
}

function parseRulesetNom(rawNom, fallbackNamespace, origin = "external") {
    const roots = parseNomBlocks(rawNom);
    const rulesetBlock = roots.find((block) => block.directive === "ruleset");
    if (!rulesetBlock) {
        throw new Error("Ruleset file must contain a top-level 'ruleset' block.");
    }
    const entityId = rulesetBlock.tokens[0] ?? "";
    const namespace = firstFieldScalar(rulesetBlock, "namespace") ?? fallbackNamespace;
    const rulesetSpec = firstFieldScalar(rulesetBlock, "ruleset_spec") ?? "0.5.0";
    const version = firstFieldScalar(rulesetBlock, "version") ?? "0.1.0";
    const description = firstFieldScalar(rulesetBlock, "description") ?? null;
    const entityRules = [];
    const blockRules = [];

    for (const block of rulesetBlock.blocks) {
        if (block.directive !== "entity_rule" && block.directive !== "block_rule") {
            continue;
        }
        const directive = firstFieldScalar(block, "directive") ?? "";
        const ruleId = block.tokens[0] ?? "";
        const fields = [];
        for (const child of block.blocks) {
            if (child.directive !== "field") {
                continue;
            }
            const fieldName = firstFieldScalar(child, "name");
            if (!fieldName) {
                continue;
            }
            const cardinalityValues = child.fields.get("cardinality")?.[0] ?? ["0", "1"];
            const fixedArgs = [];
            let restArg = null;
            for (const argBlock of child.blocks) {
                if (argBlock.directive !== "arg") {
                    continue;
                }
                const isRest = argBlock.tokens[0] === "rest";
                const primitiveType = firstFieldScalar(argBlock, "type") ?? "string";
                const enumValues = flattenFieldValues(argBlock, "enum");
                const rangeValues = argBlock.fields.get("range")?.[0] ?? null;
                const lengthValues = argBlock.fields.get("length")?.[0] ?? null;
                const rawDefault = firstFieldScalar(argBlock, "default");
                const argRecord = {
                    defaultValue:
                        rawDefault !== null
                            ? {
                                  type: primitiveType,
                                  value: coerceDefaultValue(rawDefault, primitiveType),
                              }
                            : null,
                    description: firstFieldScalar(argBlock, "description") ?? null,
                    enumValues,
                    floatRange:
                        rangeValues && rangeValues.length >= 2 && primitiveType === "float"
                            ? {
                                  max: Number.parseFloat(rangeValues[1]),
                                  min: Number.parseFloat(rangeValues[0]),
                              }
                            : null,
                    intRange:
                        rangeValues && rangeValues.length >= 2 && primitiveType === "int"
                            ? {
                                  max: Number.parseInt(rangeValues[1], 10),
                                  min: Number.parseInt(rangeValues[0], 10),
                              }
                            : null,
                    kind: isRest ? "rest" : "fixed",
                    lengthRange:
                        lengthValues && lengthValues.length >= 2
                            ? {
                                  max: Number.parseInt(lengthValues[1], 10),
                                  min: Number.parseInt(lengthValues[0], 10),
                              }
                            : null,
                    maxArgs: isRest ? parseOptionalInt(firstFieldScalar(argBlock, "max_args"), 1000) : null,
                    minArgs: isRest ? parseOptionalInt(firstFieldScalar(argBlock, "min_args"), 0) : null,
                    optional: firstFieldScalar(argBlock, "optional") === "true",
                    position: isRest ? null : parseOptionalInt(argBlock.tokens[0], fixedArgs.length + 1),
                    primitiveType,
                };
                if (isRest) {
                    restArg = argRecord;
                } else {
                    fixedArgs.push(argRecord);
                }
            }
            fields.push({
                description: firstFieldScalar(child, "description") ?? null,
                fixedArgs,
                maxOccurrences:
                    cardinalityValues[1] === "*"
                        ? 1_000_000
                        : parseOptionalInt(cardinalityValues[1], 1),
                minOccurrences: parseOptionalInt(cardinalityValues[0], 0),
                name: fieldName,
                restArg,
            });
        }
        const appliesToTokens = flattenFieldValues(block, "applies_to");
        const ruleRecord = {
            appliesTo:
                appliesToTokens.length === 0 || appliesToTokens.includes("*")
                    ? { kind: "wildcard" }
                    : { directives: appliesToTokens, kind: "explicit" },
            description: firstFieldScalar(block, "description") ?? null,
            directive,
            fields,
            namespace,
            origin,
            ruleId,
            rulesetId: entityId,
            unknownFields: firstFieldScalar(block, "unknown_fields") ?? "reject",
        };
        if (block.directive === "entity_rule") {
            entityRules.push(ruleRecord);
        } else {
            blockRules.push(ruleRecord);
        }
    }

    return {
        blockRules,
        entityRules,
        meta: { description, entityId, namespace, origin, rulesetSpec, version },
    };
}

function coerceDefaultValue(rawValue, primitive) {
    if (rawValue === null || rawValue === undefined) {
        return null;
    }
    if (primitive === "bool") {
        return rawValue === "true";
    }
    if (primitive === "int") {
        const parsed = Number.parseInt(rawValue, 10);
        return Number.isSafeInteger(parsed) ? parsed : 0;
    }
    if (primitive === "float") {
        const parsed = Number.parseFloat(rawValue);
        return Number.isFinite(parsed) ? parsed : 0;
    }
    return rawValue;
}

function firstFieldScalar(block, fieldName) {
    const rows = block.fields.get(fieldName);
    if (!rows || rows.length === 0 || rows[0].length === 0) {
        return null;
    }
    return rows[0][0];
}

function flattenFieldValues(block, fieldName) {
    const rows = block.fields.get(fieldName);
    if (!rows || rows.length === 0) {
        return [];
    }
    const out = [];
    for (const row of rows) {
        for (const item of row) {
            out.push(item);
        }
    }
    return out;
}

function parseOptionalInt(rawValue, fallback) {
    if (typeof rawValue !== "string") {
        return fallback;
    }
    const parsed = Number.parseInt(rawValue, 10);
    return Number.isSafeInteger(parsed) ? parsed : fallback;
}

function tokenizeNomLine(line) {
    /** @type {Array<string>} */
    const tokens = [];
    let index = 0;
    const length = line.length;
    while (index < length) {
        while (index < length && (line[index] === " " || line[index] === "\t")) {
            index += 1;
        }
        if (index >= length || line[index] === "#") {
            break;
        }
        if (line[index] === '"') {
            index += 1;
            let value = "";
            while (index < length && line[index] !== '"') {
                if (line[index] === "\\" && index + 1 < length) {
                    const next = line[index + 1];
                    if (next === "n") {
                        value += "\n";
                    } else if (next === "t") {
                        value += "\t";
                    } else {
                        value += next;
                    }
                    index += 2;
                    continue;
                }
                value += line[index];
                index += 1;
            }
            if (index >= length || line[index] !== '"') {
                throw new Error(`Unterminated string literal in .nom line: ${line}`);
            }
            index += 1;
            tokens.push(value);
            continue;
        }
        const start = index;
        while (index < length && line[index] !== " " && line[index] !== "\t") {
            index += 1;
        }
        tokens.push(line.slice(start, index));
    }
    return tokens;
}
