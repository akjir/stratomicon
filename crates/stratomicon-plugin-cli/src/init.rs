// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Plugin repository scaffolding (`strat-plugin init`) generating valid `plugin_spec 0.5.0`
//! manifests, `STRAT-RULESET 0.5.0` schemas, declarative views, starter UI modules, tests, and CI.

use std::fs;
use std::io::ErrorKind;
use std::path::{Path, PathBuf};

use serde::Serialize;
use stratomicon_library::{
    generate_base62_id_from_seed, NomUtcTimestamp, NOM_DEFAULT_BLOCK_ID_LEN, NOM_ENTITY_ID_LEN,
};
use stratomicon_plugin::is_valid_plugin_identifier;

use crate::cli::{InitArgs, InitTemplate};
use crate::js_css_lint::is_symlink_or_reparse;

/// Summary returned after scaffolding a starter plugin repository.
#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InitReport {
    /// Sorted plugin-relative paths written into `target_dir`.
    pub created_files: Vec<String>,
    /// Canonical lowercase plugin identifier.
    pub plugin_id: String,
    /// Target filesystem directory where the plugin was created.
    pub target_dir: String,
    /// Selected starter template name.
    pub template: String,
}

/// Deterministic identifier and timestamp bundle shared across one generated plugin template.
struct ScaffoldContext {
    display_name: String,
    plugin_id: String,
    timestamp: String,
}

impl ScaffoldContext {
    /// Derives a deterministic 6-character Base62 block ID scoped to `label`.
    fn block_id(&self, label: &str) -> String {
        let seed = format!("strat-plugin:{}:block:{label}", self.plugin_id);
        generate_base62_id_from_seed(seed.as_bytes(), NOM_DEFAULT_BLOCK_ID_LEN)
    }

    /// Derives a deterministic 10-character Base62 entity ID scoped to `label`.
    fn entity_id(&self, label: &str) -> String {
        let seed = format!("strat-plugin:{}:entity:{label}", self.plugin_id);
        generate_base62_id_from_seed(seed.as_bytes(), NOM_ENTITY_ID_LEN)
    }
}

/// Scaffolds a new Stratomicon plugin repository from [`InitArgs`].
///
/// Refuses to overwrite an existing non-empty target directory unless `args.force` is set.
///
/// # Errors
///
/// Returns a concise Sentence-case error string when validation, target checks, or file writes fail.
pub fn init_plugin(args: &InitArgs) -> Result<InitReport, String> {
    if !is_valid_plugin_identifier(&args.plugin_id) {
        return Err(
            "Plugin ID must use 1 to 32 lowercase ASCII letters, digits, or hyphens, start with a letter, and cannot be `core`."
                .to_owned(),
        );
    }

    let display_name = match &args.name {
        Some(custom) => validate_display_name(custom)?,
        None => default_sentence_case_name(&args.plugin_id),
    };
    let target_dir = args
        .dir
        .clone()
        .unwrap_or_else(|| PathBuf::from(&args.plugin_id));
    ensure_target_directory_ready(&target_dir, args.force)?;

    let context = ScaffoldContext {
        display_name,
        plugin_id: args.plugin_id.clone(),
        timestamp: NomUtcTimestamp::now().format_rfc3339_utc(),
    };

    let mut files = match args.template {
        InitTemplate::WindowMulti => build_window_multi_files(&context),
        InitTemplate::WindowSingle => build_window_single_files(&context),
        InitTemplate::BlockHandler => build_block_handler_files(&context),
        InitTemplate::Declarative => build_declarative_files(&context),
    };
    files.sort_unstable_by(|left, right| left.0.cmp(&right.0));

    let mut created_files = Vec::with_capacity(files.len());
    for (relative_path, content) in files {
        write_scaffold_file(&target_dir, &relative_path, &content)?;
        created_files.push(relative_path);
    }

    Ok(InitReport {
        created_files,
        plugin_id: args.plugin_id.clone(),
        target_dir: target_dir.to_string_lossy().into_owned(),
        template: args.template.as_str().to_owned(),
    })
}

/// Builds starter files for the `block-handler` template (`.nom` `block_handler` + Framed Card).
fn build_block_handler_files(ctx: &ScaffoldContext) -> Vec<(String, String)> {
    let id = &ctx.plugin_id;
    let name = escape_nom_string(&ctx.display_name);
    let ts = &ctx.timestamp;
    let tag_name = format!("strat-{id}-card");

    let manifest = format!(
        "NOM 1.0.0\n\
         \n\
         plugin {ent} {ts} {{\n\
         \x20   plugin_spec 0.5.0\n\
         \x20   id {id}\n\
         \x20   name \"{name}\"\n\
         \x20   version 0.1.0\n\
         \x20   description \"Custom .nom block handler plugin for {name}.\"\n\
         \x20   origin external\n\
         \x20   permissions file:read\n\
         \n\
         \x20   ui {blk_ui} {ts} {{\n\
         \x20       entry \"ui/block.js\"\n\
         \x20       styles \"ui/block.css\"\n\
         \x20   }}\n\
         \n\
         \x20   ruleset_file {blk_rs} {ts} {{\n\
         \x20       path \"rulesets/block.nom\"\n\
         \x20   }}\n\
         \n\
         \x20   block_handler {blk_bh} {ts} {{\n\
         \x20       directive {id}::card\n\
         \x20       applies_to *\n\
         \x20       tag_name {tag_name}\n\
         \x20       priority 100\n\
         \x20   }}\n\
         }}\n",
        ent = ctx.entity_id("manifest"),
        blk_ui = ctx.block_id("ui"),
        blk_rs = ctx.block_id("ruleset"),
        blk_bh = ctx.block_id("block-handler"),
    );

    let ruleset = format!(
        "NOM 1.0.0\n\
         \n\
         ruleset {ent} {ts} {{\n\
         \x20   ruleset_spec 0.5.0\n\
         \x20   version 0.1.0\n\
         \x20   namespace {id}\n\
         \x20   description \"Custom card block schema for {name}.\"\n\
         \n\
         \x20   block_rule {blk_rule} {ts} {{\n\
         \x20       directive {id}::card\n\
         \x20       applies_to *\n\
         \x20       description \"Framed summary card block.\"\n\
         \x20       sub_blocks closed\n\
         \x20       unknown_fields preserve\n\
         \n\
         \x20       field title {{\n\
         \x20           name title\n\
         \x20           cardinality 0 1\n\
         \x20           description \"Card heading.\"\n\
         \x20           arg 1 {{\n\
         \x20               type string\n\
         \x20               length 0 256\n\
         \x20           }}\n\
         \x20       }}\n\
         \n\
         \x20       field summary {{\n\
         \x20           name summary\n\
         \x20           cardinality 0 1\n\
         \x20           description \"Card body summary.\"\n\
         \x20           arg 1 {{\n\
         \x20               type string\n\
         \x20               length 0 1024\n\
         \x20           }}\n\
         \x20       }}\n\
         \n\
         \x20       field tone {{\n\
         \x20           name tone\n\
         \x20           cardinality 0 1\n\
         \x20           description \"Semantic badge tone.\"\n\
         \x20           arg 1 {{\n\
         \x20               type enum\n\
         \x20               values neutral info warn\n\
         \x20               default neutral\n\
         \x20           }}\n\
         \x20       }}\n\
         \x20   }}\n\
         }}\n",
        ent = ctx.entity_id("ruleset-block"),
        blk_rule = ctx.block_id("rule-card"),
    );

    let block_js = format!(
        "// SPDX-License-Identifier: GPL-3.0-or-later\n\
         // Copyright (C) 2026 Stratomicon Plugin Author\n\
         \n\
         /**\n\
          * Custom `.nom` block handler (`{id}::card`) rendering a Framed Block Card.\n\
          */\n\
         \n\
         export const CARD_TAG_NAME = \"{tag_name}\";\n\
         \n\
         const ALLOWED_TONES = [\"neutral\", \"info\", \"warn\"];\n\
         const FORBIDDEN_KEYS = new Set([\"__proto__\", \"constructor\", \"prototype\"]);\n\
         \n\
         /**\n\
          * Registers the custom block Web Component idempotently.\n\
          * Uses `ui.dom.defineNomElement` when supplied, with a standalone fallback for bare unit tests.\n\
          * @param {{any}} [globalObject] Target window or sandbox global.\n\
          * @param {{any}} [ui] Optional `STRATOMICON_UI` kit exposing `ui.dom.defineNomElement`.\n\
          */\n\
         export function registerNomComponents(globalObject = globalThis, ui = null) {{\n\
         \x20   if (typeof ui?.dom?.defineNomElement === \"function\") {{\n\
         \x20       ui.dom.defineNomElement(\n\
         \x20           CARD_TAG_NAME,\n\
         \x20           {{\n\
         \x20               chrome: \"framed\",\n\
         \x20               mount(host, ctx, scope) {{\n\
         \x20                   return mountCardBlock(host, ctx, scope);\n\
         \x20               }},\n\
         \x20           }},\n\
         \x20           globalObject\n\
         \x20       );\n\
         \x20       return;\n\
         \x20   }}\n\
         \n\
         \x20   const registry = globalObject?.customElements;\n\
         \x20   const BaseElement = globalObject?.HTMLElement ?? globalThis?.HTMLElement;\n\
         \x20   if (!registry || typeof registry.define !== \"function\" || typeof BaseElement !== \"function\") {{\n\
         \x20       return;\n\
         \x20   }}\n\
         \x20   if (typeof registry.get === \"function\" && registry.get(CARD_TAG_NAME)) {{\n\
         \x20       return;\n\
         \x20   }}\n\
         \n\
         \x20   class PluginCardBlock extends BaseElement {{\n\
         \x20       constructor() {{\n\
         \x20           super();\n\
         \x20           this.activeCleanup = null;\n\
         \x20           this.pluginContext = null;\n\
         \x20       }}\n\
         \n\
         \x20       disconnectedCallback() {{\n\
         \x20           this.cleanupRender();\n\
         \x20           this.pluginContext = null;\n\
         \x20           this.replaceChildren?.();\n\
         \x20       }}\n\
         \n\
         \x20       setPluginContext(pluginContext) {{\n\
         \x20           this.pluginContext = pluginContext ?? null;\n\
         \x20           this.render();\n\
         \x20       }}\n\
         \n\
         \x20       updateNomContext(nextNomContext) {{\n\
         \x20           if (!this.pluginContext) {{\n\
         \x20               return;\n\
         \x20           }}\n\
         \x20           this.pluginContext = Object.freeze({{ ...this.pluginContext, nom: nextNomContext }});\n\
         \x20           this.render();\n\
         \x20       }}\n\
         \n\
         \x20       cleanupRender() {{\n\
         \x20           if (typeof this.activeCleanup === \"function\") {{\n\
         \x20               const cleanup = this.activeCleanup;\n\
         \x20               this.activeCleanup = null;\n\
         \x20               cleanup();\n\
         \x20           }}\n\
         \x20       }}\n\
         \n\
         \x20       render() {{\n\
         \x20           this.cleanupRender();\n\
         \x20           const ctx = this.pluginContext;\n\
         \x20           if (!ctx?.nom) {{\n\
         \x20               return;\n\
         \x20           }}\n\
         \x20           const scope = ctx.ui?.dom?.createDisposableScope?.(ctx.signal ?? null) ?? null;\n\
         \x20           const unmount = mountCardBlock(this, ctx, scope);\n\
         \x20           this.activeCleanup = () => {{\n\
         \x20               if (typeof unmount === \"function\") {{\n\
         \x20                   unmount();\n\
         \x20               }}\n\
         \x20               scope?.dispose();\n\
         \x20           }};\n\
         \x20       }}\n\
         \x20   }}\n\
         \n\
         \x20   registry.define(CARD_TAG_NAME, PluginCardBlock);\n\
         }}\n\
         \n\
         function mountCardBlock(host, ctx, scope) {{\n\
         \x20   const nom = ctx?.nom;\n\
         \x20   if (!ctx || !nom) {{\n\
         \x20       return undefined;\n\
         \x20   }}\n\
         \x20   const doc = ctx.documentObject ?? host.ownerDocument ?? globalThis.document;\n\
         \x20   let currentBlock = nom.block;\n\
         \x20   const title = readField(currentBlock, \"title\", \"Untitled card\");\n\
         \x20   const summary = readField(currentBlock, \"summary\", \"\");\n\
         \x20   const tone = normalizeTone(readField(currentBlock, \"tone\", \"neutral\"));\n\
         \n\
         \x20   if (nom.isInlineEditing && !nom.readOnly) {{\n\
         \x20       nom.onRegisterCardChrome?.(\"default\");\n\
         \x20       const editor = doc.createElement(\"div\");\n\
         \x20       editor.className = \"{id}-card-editor\";\n\
         \x20       const input = doc.createElement(\"input\");\n\
         \x20       input.type = \"text\";\n\
         \x20       input.className = \"{id}-card-input\";\n\
         \x20       input.value = title;\n\
         \x20       const handleInput = () => {{\n\
         \x20           currentBlock = patchCardFields(ctx, currentBlock, {{ title: input.value.trim() }});\n\
         \x20           nom.onInputBlock?.(currentBlock);\n\
         \x20       }};\n\
         \x20       let removeListener = () => {{}};\n\
         \x20       if (typeof scope?.on === \"function\") {{\n\
         \x20           scope.on(input, \"input\", handleInput);\n\
         \x20       }} else {{\n\
         \x20           input.addEventListener(\"input\", handleInput);\n\
         \x20           removeListener = () => input.removeEventListener?.(\"input\", handleInput);\n\
         \x20       }}\n\
         \x20       editor.appendChild(input);\n\
         \x20       host.replaceChildren(editor);\n\
         \x20       return removeListener;\n\
         \x20   }}\n\
         \n\
         \x20   nom.onRegisterCardChrome?.(\"framed\");\n\
         \x20   const root = doc.createElement(\"div\");\n\
         \x20   root.className = \"{id}-card-view\";\n\
         \x20   const heading = doc.createElement(\"div\");\n\
         \x20   heading.className = \"{id}-card-title\";\n\
         \x20   heading.textContent = title;\n\
         \x20   const badge = ctx.ui?.components?.createBadge?.(doc, {{ label: tone, tone }});\n\
         \x20   const header = doc.createElement(\"div\");\n\
         \x20   header.className = \"{id}-card-header\";\n\
         \x20   header.appendChild(heading);\n\
         \x20   if (badge) {{\n\
         \x20       header.appendChild(badge);\n\
         \x20   }}\n\
         \x20   root.appendChild(header);\n\
         \x20   if (summary.length > 0) {{\n\
         \x20       const body = doc.createElement(\"p\");\n\
         \x20       body.className = \"{id}-card-summary\";\n\
         \x20       body.textContent = summary;\n\
         \x20       root.appendChild(body);\n\
         \x20   }}\n\
         \x20   host.replaceChildren(root);\n\
         \x20   return undefined;\n\
         }}\n\
         \n\
         function buildFieldMember(name, value) {{\n\
         \x20   const token =\n\
         \x20       typeof value === \"boolean\" || typeof value === \"number\"\n\
         \x20           ? {{ kind: \"bare\", value: String(value) }}\n\
         \x20           : {{ kind: \"quoted\", value: String(value) }};\n\
         \x20   return {{ arguments: [token], kind: \"field\", name }};\n\
         }}\n\
         \n\
         function normalizeTone(value) {{\n\
         \x20   return ALLOWED_TONES.includes(value) ? value : \"neutral\";\n\
         }}\n\
         \n\
         function patchBlockFieldsFallback(block, fieldUpdates) {{\n\
         \x20   const updates = fieldUpdates && typeof fieldUpdates === \"object\" ? fieldUpdates : {{}};\n\
         \x20   const handled = new Set();\n\
         \x20   const existingChildren = Array.isArray(block?.children) ? block.children : [];\n\
         \x20   const nextChildren = [];\n\
         \x20   let firstSubBlockIndex = -1;\n\
         \n\
         \x20   for (const member of existingChildren) {{\n\
         \x20       if (!member || typeof member !== \"object\") {{\n\
         \x20           continue;\n\
         \x20       }}\n\
         \x20       if (member.kind !== \"field\") {{\n\
         \x20           if (firstSubBlockIndex < 0) {{\n\
         \x20               firstSubBlockIndex = nextChildren.length;\n\
         \x20           }}\n\
         \x20           nextChildren.push(member);\n\
         \x20           continue;\n\
         \x20       }}\n\
         \x20       const fieldName = member.name;\n\
         \x20       if (!Object.hasOwn(updates, fieldName) || FORBIDDEN_KEYS.has(fieldName)) {{\n\
         \x20           nextChildren.push(member);\n\
         \x20           continue;\n\
         \x20       }}\n\
         \x20       if (handled.has(fieldName)) {{\n\
         \x20           continue;\n\
         \x20       }}\n\
         \x20       handled.add(fieldName);\n\
         \x20       const value = updates[fieldName];\n\
         \x20       if (value !== null && value !== undefined) {{\n\
         \x20           nextChildren.push(buildFieldMember(fieldName, value));\n\
         \x20       }}\n\
         \x20   }}\n\
         \n\
         \x20   const appended = [];\n\
         \x20   for (const key of Object.keys(updates)) {{\n\
         \x20       if (FORBIDDEN_KEYS.has(key) || handled.has(key)) {{\n\
         \x20           continue;\n\
         \x20       }}\n\
         \x20       handled.add(key);\n\
         \x20       const value = updates[key];\n\
         \x20       if (value !== null && value !== undefined) {{\n\
         \x20           appended.push(buildFieldMember(key, value));\n\
         \x20       }}\n\
         \x20   }}\n\
         \x20   if (appended.length > 0) {{\n\
         \x20       if (firstSubBlockIndex >= 0) {{\n\
         \x20           nextChildren.splice(firstSubBlockIndex, 0, ...appended);\n\
         \x20       }} else {{\n\
         \x20           nextChildren.push(...appended);\n\
         \x20       }}\n\
         \x20   }}\n\
         \n\
         \x20   return {{ ...block, children: nextChildren }};\n\
         }}\n\
         \n\
         function patchCardFields(ctx, block, fieldUpdates) {{\n\
         \x20   if (typeof ctx?.ui?.dom?.patchNomBlockFields === \"function\") {{\n\
         \x20       return ctx.ui.dom.patchNomBlockFields(block, fieldUpdates);\n\
         \x20   }}\n\
         \x20   return patchBlockFieldsFallback(block, fieldUpdates);\n\
         }}\n\
         \n\
         function readField(block, name, fallback) {{\n\
         \x20   for (const member of block?.children ?? []) {{\n\
         \x20       if (member.kind === \"field\" && member.name === name) {{\n\
         \x20           return String(member.arguments?.[0]?.value ?? fallback);\n\
         \x20       }}\n\
         \x20   }}\n\
         \x20   return fallback;\n\
         }}\n"
    );

    let block_css = format!(
        "/* Tier 2 themed styles for {id} block handler */\n\
         \n\
         .{id}-card-view,\n\
         .{id}-card-editor {{\n\
         \x20   display: flex;\n\
         \x20   flex-direction: column;\n\
         \x20   gap: 8px;\n\
         \x20   padding: 12px;\n\
         \x20   color: var(--text);\n\
         }}\n\
         \n\
         .{id}-card-header {{\n\
         \x20   display: flex;\n\
         \x20   align-items: center;\n\
         \x20   justify-content: space-between;\n\
         \x20   gap: 8px;\n\
         }}\n\
         \n\
         .{id}-card-title {{\n\
         \x20   font-weight: 600;\n\
         \x20   color: var(--text);\n\
         }}\n\
         \n\
         .{id}-card-summary {{\n\
         \x20   margin: 0;\n\
         \x20   color: var(--text-muted);\n\
         }}\n\
         \n\
         .{id}-card-input {{\n\
         \x20   width: 100%;\n\
         \x20   padding: 6px 8px;\n\
         \x20   border: 1px solid var(--border);\n\
         \x20   border-radius: var(--radius);\n\
         \x20   background: var(--surface-alt);\n\
         \x20   color: var(--text);\n\
         }}\n"
    );

    let test_js = format!(
        "// SPDX-License-Identifier: GPL-3.0-or-later\n\
         // Copyright (C) 2026 Stratomicon Plugin Author\n\
         \n\
         import assert from \"node:assert/strict\";\n\
         import test from \"node:test\";\n\
         \n\
         import {{ CARD_TAG_NAME, registerNomComponents }} from \"../ui/block.js\";\n\
         \n\
         test(\"registerNomComponents defines {tag_name} standalone when ui is omitted\", () => {{\n\
         \x20   const defined = new Map();\n\
         \x20   const fakeGlobal = {{\n\
         \x20       HTMLElement: class {{}},\n\
         \x20       customElements: {{\n\
         \x20           define: (name, ctor) => defined.set(name, ctor),\n\
         \x20           get: (name) => defined.get(name),\n\
         \x20       }},\n\
         \x20   }};\n\
         \x20   registerNomComponents(fakeGlobal);\n\
         \x20   assert.equal(defined.has(CARD_TAG_NAME), true);\n\
         }});\n\
         \n\
         test(\"registerNomComponents delegates to ui.dom.defineNomElement when provided\", () => {{\n\
         \x20   const calls = [];\n\
         \x20   const fakeGlobal = {{}};\n\
         \x20   const mockUi = {{\n\
         \x20       dom: {{\n\
         \x20           defineNomElement(tagName, spec, targetGlobal) {{\n\
         \x20               calls.push({{\n\
         \x20                   chrome: spec?.chrome,\n\
         \x20                   hasMount: typeof spec?.mount === \"function\",\n\
         \x20                   sameGlobal: targetGlobal === fakeGlobal,\n\
         \x20                   tagName,\n\
         \x20               }});\n\
         \x20               return true;\n\
         \x20           }},\n\
         \x20       }},\n\
         \x20   }};\n\
         \x20   registerNomComponents(fakeGlobal, mockUi);\n\
         \x20   assert.equal(calls.length, 1);\n\
         \x20   assert.equal(calls[0].tagName, CARD_TAG_NAME);\n\
         \x20   assert.equal(calls[0].chrome, \"framed\");\n\
         \x20   assert.equal(calls[0].hasMount, true);\n\
         \x20   assert.equal(calls[0].sameGlobal, true);\n\
         }});\n"
    );

    vec![
        ("plugin.nom".to_owned(), manifest),
        ("rulesets/block.nom".to_owned(), ruleset),
        ("ui/block.js".to_owned(), block_js),
        ("ui/block.css".to_owned(), block_css),
        ("jsconfig.json".to_owned(), starter_jsconfig()),
        ("tests/plugin.test.mjs".to_owned(), test_js),
        (
            ".github/workflows/plugin-ci.yml".to_owned(),
            starter_ci_workflow(true),
        ),
    ]
}

/// Builds starter files for the zero-code `declarative` template (`ruleset_file` + `view_file`s).
fn build_declarative_files(ctx: &ScaffoldContext) -> Vec<(String, String)> {
    let id = &ctx.plugin_id;
    let name = escape_nom_string(&ctx.display_name);
    let ts = &ctx.timestamp;

    let manifest = format!(
        "NOM 1.0.0\n\
         \n\
         plugin {ent} {ts} {{\n\
         \x20   plugin_spec 0.5.0\n\
         \x20   id {id}\n\
         \x20   name \"{name}\"\n\
         \x20   version 0.1.0\n\
         \x20   description \"Zero-code declarative ruleset and views plugin for {name}.\"\n\
         \x20   origin external\n\
         \n\
         \x20   ruleset_file {blk_rs} {ts} {{\n\
         \x20       path \"rulesets/items.nom\"\n\
         \x20   }}\n\
         \n\
         \x20   view_file {blk_vt} {ts} {{\n\
         \x20       path \"views/items-table.nom\"\n\
         \x20   }}\n\
         \n\
         \x20   view_file {blk_vb} {ts} {{\n\
         \x20       path \"views/items-board.nom\"\n\
         \x20   }}\n\
         }}\n",
        ent = ctx.entity_id("manifest"),
        blk_rs = ctx.block_id("ruleset-items"),
        blk_vt = ctx.block_id("view-table"),
        blk_vb = ctx.block_id("view-board"),
    );

    let ruleset = format!(
        "NOM 1.0.0\n\
         \n\
         ruleset {ent} {ts} {{\n\
         \x20   ruleset_spec 0.5.0\n\
         \x20   version 0.1.0\n\
         \x20   namespace {id}\n\
         \x20   description \"Declarative item entity schema for {name}.\"\n\
         \n\
         \x20   entity_rule {blk_rule} {ts} {{\n\
         \x20       directive {id}::item\n\
         \x20       description \"Trackable item rendered by declarative table and board views.\"\n\
         \x20       blocks open\n\
         \x20       unknown_blocks preserve\n\
         \x20       unknown_fields preserve\n\
         \n\
         \x20       field status {{\n\
         \x20           name status\n\
         \x20           cardinality 1 1\n\
         \x20           description \"Workflow status column.\"\n\
         \x20           arg 1 {{\n\
         \x20               type enum\n\
         \x20               values open in_progress done\n\
         \x20               default open\n\
         \x20           }}\n\
         \x20       }}\n\
         \n\
         \x20       field priority {{\n\
         \x20           name priority\n\
         \x20           cardinality 0 1\n\
         \x20           description \"Item priority level.\"\n\
         \x20           arg 1 {{\n\
         \x20               type enum\n\
         \x20               values low medium high\n\
         \x20               default medium\n\
         \x20           }}\n\
         \x20       }}\n\
         \n\
         \x20       field due_date {{\n\
         \x20           name due_date\n\
         \x20           cardinality 0 1\n\
         \x20           description \"Optional target date.\"\n\
         \x20           arg 1 {{\n\
         \x20               type date\n\
         \x20           }}\n\
         \x20       }}\n\
         \n\
         \x20       field archived {{\n\
         \x20           name archived\n\
         \x20           cardinality 0 1\n\
         \x20           description \"Hide archived items from active views.\"\n\
         \x20           arg 1 {{\n\
         \x20               type bool\n\
         \x20               default false\n\
         \x20           }}\n\
         \x20       }}\n\
         \x20   }}\n\
         }}\n",
        ent = ctx.entity_id("ruleset-items"),
        blk_rule = ctx.block_id("entity-item"),
    );

    let table_view = format!(
        "NOM 1.0.0\n\
         \n\
         view {ent} {ts} {{\n\
         \x20   view_spec 0.1.0\n\
         \x20   id {id}-table\n\
         \x20   title \"{name} table\"\n\
         \x20   view_type table\n\
         \x20   icon grid\n\
         \x20   order 20\n\
         \x20   page_size 50\n\
         \x20   description \"Sortable table of active items.\"\n\
         \n\
         \x20   source {src} {ts} {{\n\
         \x20       target entities\n\
         \x20       entity_type {id}::item\n\
         \n\
         \x20       filter {flt} {{\n\
         \x20           field archived\n\
         \x20           op neq\n\
         \x20           value true\n\
         \x20       }}\n\
         \n\
         \x20       sort {srt} {{\n\
         \x20           by field\n\
         \x20           field due_date\n\
         \x20           direction asc\n\
         \x20       }}\n\
         \x20   }}\n\
         \n\
         \x20   column {c1} {ts} {{\n\
         \x20       field title\n\
         \x20       label \"Item\"\n\
         \x20       renderer text\n\
         \x20       sortable true\n\
         \x20   }}\n\
         \n\
         \x20   column {c2} {ts} {{\n\
         \x20       field status\n\
         \x20       label \"Status\"\n\
         \x20       renderer badge\n\
         \x20       sortable true\n\
         \x20   }}\n\
         \n\
         \x20   column {c3} {ts} {{\n\
         \x20       field priority\n\
         \x20       label \"Priority\"\n\
         \x20       renderer badge\n\
         \x20       sortable true\n\
         \x20   }}\n\
         \n\
         \x20   column {c4} {ts} {{\n\
         \x20       field due_date\n\
         \x20       label \"Due date\"\n\
         \x20       renderer date\n\
         \x20       sortable true\n\
         \x20   }}\n\
         \n\
         \x20   action {a1} {ts} {{\n\
         \x20       kind open_entity\n\
         \x20       label \"Open item\"\n\
         \x20   }}\n\
         \n\
         \x20   action {a2} {ts} {{\n\
         \x20       kind create_entity\n\
         \x20       label \"New item\"\n\
         \x20       entity_type {id}::item\n\
         \x20       target_folder \"items\"\n\
         \x20   }}\n\
         }}\n",
        ent = ctx.entity_id("view-table"),
        src = ctx.block_id("vt-src"),
        flt = ctx.block_id("vt-flt"),
        srt = ctx.block_id("vt-srt"),
        c1 = ctx.block_id("vt-c1"),
        c2 = ctx.block_id("vt-c2"),
        c3 = ctx.block_id("vt-c3"),
        c4 = ctx.block_id("vt-c4"),
        a1 = ctx.block_id("vt-a1"),
        a2 = ctx.block_id("vt-a2"),
    );

    let board_view = format!(
        "NOM 1.0.0\n\
         \n\
         view {ent} {ts} {{\n\
         \x20   view_spec 0.1.0\n\
         \x20   id {id}-board\n\
         \x20   title \"{name} board\"\n\
         \x20   view_type board\n\
         \x20   icon columns\n\
         \x20   order 10\n\
         \x20   page_size 100\n\
         \x20   group_by status\n\
         \x20   group_order open in_progress done\n\
         \x20   description \"Kanban board grouping active items by status.\"\n\
         \n\
         \x20   source {src} {ts} {{\n\
         \x20       target entities\n\
         \x20       entity_type {id}::item\n\
         \n\
         \x20       filter {flt} {{\n\
         \x20           field archived\n\
         \x20           op neq\n\
         \x20           value true\n\
         \x20       }}\n\
         \n\
         \x20       sort {srt} {{\n\
         \x20           by field\n\
         \x20           field due_date\n\
         \x20           direction asc\n\
         \x20       }}\n\
         \x20   }}\n\
         \n\
         \x20   column {c1} {ts} {{\n\
         \x20       field title\n\
         \x20       label \"Item\"\n\
         \x20       renderer text\n\
         \x20   }}\n\
         \n\
         \x20   column {c2} {ts} {{\n\
         \x20       field priority\n\
         \x20       label \"Priority\"\n\
         \x20       renderer badge\n\
         \x20   }}\n\
         \n\
         \x20   action {a1} {ts} {{\n\
         \x20       kind open_entity\n\
         \x20       label \"Open item\"\n\
         \x20   }}\n\
         \n\
         \x20   action {a2} {ts} {{\n\
         \x20       kind set_entity_field\n\
         \x20       label \"Mark done\"\n\
         \x20       field status\n\
         \x20       value done\n\
         \x20   }}\n\
         }}\n",
        ent = ctx.entity_id("view-board"),
        src = ctx.block_id("vb-src"),
        flt = ctx.block_id("vb-flt"),
        srt = ctx.block_id("vb-srt"),
        c1 = ctx.block_id("vb-c1"),
        c2 = ctx.block_id("vb-c2"),
        a1 = ctx.block_id("vb-a1"),
        a2 = ctx.block_id("vb-a2"),
    );

    vec![
        ("plugin.nom".to_owned(), manifest),
        ("rulesets/items.nom".to_owned(), ruleset),
        ("views/items-table.nom".to_owned(), table_view),
        ("views/items-board.nom".to_owned(), board_view),
        (
            ".github/workflows/plugin-ci.yml".to_owned(),
            starter_ci_workflow(false),
        ),
    ]
}

/// Builds starter files for the `window-multi` template using per-slot `entry`/`styles`.
fn build_window_multi_files(ctx: &ScaffoldContext) -> Vec<(String, String)> {
    let id = &ctx.plugin_id;
    let name = escape_nom_string(&ctx.display_name);
    let ts = &ctx.timestamp;

    let manifest = format!(
        "NOM 1.0.0\n\
         \n\
         plugin {ent} {ts} {{\n\
         \x20   plugin_spec 0.5.0\n\
         \x20   id {id}\n\
         \x20   name \"{name}\"\n\
         \x20   version 0.1.0\n\
         \x20   description \"Multi-window Tile Shell plugin for {name}.\"\n\
         \x20   origin external\n\
         \x20   permissions config:read config:write file:read\n\
         \n\
         \x20   ui_slot {slot_win} {ts} {{\n\
         \x20       id main\n\
         \x20       region window\n\
         \x20       title \"{name}\"\n\
         \x20       icon layers\n\
         \x20       window_mode multi\n\
         \x20       min_width 320\n\
         \x20       min_height 220\n\
         \x20       order 40\n\
         \x20       entry \"ui/window.js\"\n\
         \x20       styles \"ui/window.css\"\n\
         \x20   }}\n\
         \n\
         \x20   ui_slot {slot_set} {ts} {{\n\
         \x20       id settings\n\
         \x20       region settings\n\
         \x20       title \"{name}\"\n\
         \x20       order 50\n\
         \x20       entry \"ui/settings.js\"\n\
         \x20       styles \"ui/window.css\"\n\
         \x20   }}\n\
         \n\
         \x20   ruleset_file {blk_rs} {ts} {{\n\
         \x20       path \"rulesets/config.nom\"\n\
         \x20   }}\n\
         \n\
         \x20   config_section {blk_cfg} {ts} {{\n\
         \x20       section config\n\
         \x20       tier_policy portable\n\
         \x20       description \"Persisted display preferences for {name}.\"\n\
         \x20   }}\n\
         }}\n",
        ent = ctx.entity_id("manifest"),
        slot_win = ctx.block_id("slot-window"),
        slot_set = ctx.block_id("slot-settings"),
        blk_rs = ctx.block_id("ruleset-cfg"),
        blk_cfg = ctx.block_id("config-section"),
    );

    let window_js = format!(
        "// SPDX-License-Identifier: GPL-3.0-or-later\n\
         // Copyright (C) 2026 Stratomicon Plugin Author\n\
         \n\
         /**\n\
          * Multi-window Tile Shell entry for `{id}`.\n\
          */\n\
         \n\
         /**\n\
          * Activates the multi-window plugin slot.\n\
          * @param {{any}} context Host-supplied plugin context.\n\
          * @returns {{Promise<{{ dispose: () => void }}>}}\n\
          */\n\
         export async function activate(context) {{\n\
         \x20   const {{ documentObject, shell, signal, ui }} = context;\n\
         \x20   const doc = documentObject ?? globalThis.document;\n\
         \x20   if (signal?.aborted) {{\n\
         \x20       return {{ dispose() {{}} }};\n\
         \x20   }}\n\
         \x20   const pluginScope = ui?.dom?.createDisposableScope?.(signal) ?? null;\n\
         \x20   const disposers = [];\n\
         \x20   const trackDisposer = (disposer) => {{\n\
         \x20       if (typeof disposer !== \"function\") {{\n\
         \x20           return;\n\
         \x20       }}\n\
         \x20       if (pluginScope) {{\n\
         \x20           pluginScope.add(disposer);\n\
         \x20       }} else {{\n\
         \x20           disposers.push(disposer);\n\
         \x20       }}\n\
         \x20   }};\n\
         \n\
         \x20   let activeDensity = \"comfortable\";\n\
         \x20   const densityListeners = new Set();\n\
         \x20   trackDisposer(() => densityListeners.clear());\n\
         \n\
         \x20   const stopConfigWatch = context.config?.watch?.(\n\
         \x20       {{ kind: \"plugin\", name: \"{id}\" }},\n\
         \x20       (sectionValues) => {{\n\
         \x20           activeDensity = normalizeDensity(sectionValues?.density);\n\
         \x20           for (const listener of densityListeners) {{\n\
         \x20               listener(activeDensity);\n\
         \x20           }}\n\
         \x20       }},\n\
         \x20       {{ immediate: true }}\n\
         \x20   );\n\
         \x20   trackDisposer(stopConfigWatch);\n\
         \n\
         \x20   if (typeof shell?.mountWindowSlot === \"function\") {{\n\
         \x20       trackDisposer(\n\
         \x20           shell.mountWindowSlot(\"main\", (windowContext) => {{\n\
         \x20               const {{ container, signal: winSignal, windowShell }} = windowContext;\n\
         \x20               const windowScope = ui?.dom?.createDisposableScope?.(winSignal ?? signal) ?? null;\n\
         \x20               const windowDisposers = [];\n\
         \x20               const trackWindowDisposer = (disposer) => {{\n\
         \x20                   if (typeof disposer !== \"function\") {{\n\
         \x20                       return;\n\
         \x20                   }}\n\
         \x20                   if (windowScope) {{\n\
         \x20                       windowScope.add(disposer);\n\
         \x20                   }} else {{\n\
         \x20                       windowDisposers.push(disposer);\n\
         \x20                   }}\n\
         \x20               }};\n\
         \n\
         \x20               const localState = {{ filterText: \"\", trimmed: false, visible: true }};\n\
         \x20               windowShell?.setTitle?.(\"{name}\");\n\
         \n\
         \x20               const stateHandle = windowShell?.registerStateProvider?.({{\n\
         \x20                   version: 1,\n\
         \x20                   capture() {{\n\
         \x20                       return {{ filterText: localState.filterText }};\n\
         \x20                   }},\n\
         \x20                   restore(entry) {{\n\
         \x20                       if (!entry || entry.version !== 1 || typeof entry.data?.filterText !== \"string\") {{\n\
         \x20                           return false;\n\
         \x20                       }}\n\
         \x20                       localState.filterText = entry.data.filterText;\n\
         \x20                       return true;\n\
         \x20                   }},\n\
         \x20                   resetToDefault() {{\n\
         \x20                       localState.filterText = \"\";\n\
         \x20                   }},\n\
         \x20               }});\n\
         \x20               if (stateHandle?.dispose) {{\n\
         \x20                   trackWindowDisposer(() => stateHandle.dispose());\n\
         \x20               }}\n\
         \n\
         \x20               const statusBadge = ui?.components?.createBadge?.(doc, {{\n\
         \x20                   label: \"Density: \" + activeDensity,\n\
         \x20                   tone: \"neutral\",\n\
         \x20               }});\n\
         \x20               const note = doc.createElement(\"p\");\n\
         \x20               note.className = \"{id}-note\";\n\
         \x20               const children = statusBadge ? [statusBadge, note] : [note];\n\
         \x20               const surface = ui?.components?.createSurface?.(doc, {{\n\
         \x20                   children,\n\
         \x20                   className: \"{id}-surface\",\n\
         \x20                   plane: \"workspace\",\n\
         \x20               }}) ?? note;\n\
         \n\
         \x20               const syncWorkspaceStatus = () => {{\n\
         \x20                   surface.setAttribute?.(\"data-density\", activeDensity);\n\
         \x20                   if (statusBadge) {{\n\
         \x20                       statusBadge.textContent = localState.trimmed\n\
         \x20                           ? \"Paused\"\n\
         \x20                           : \"Density: \" + activeDensity;\n\
         \x20                   }}\n\
         \x20                   note.textContent = localState.trimmed\n\
         \x20                       ? \"{name} workspace paused while hidden.\"\n\
         \x20                       : \"{name} multi-window workspace is active (\" + activeDensity + \" density).\";\n\
         \x20               }};\n\
         \n\
         \x20               syncWorkspaceStatus();\n\
         \x20               densityListeners.add(syncWorkspaceStatus);\n\
         \x20               container.replaceChildren(surface);\n\
         \n\
         \x20               const visibility = ui?.dom?.observeTileVisibility?.(container, {{\n\
         \x20                   onRestore() {{\n\
         \x20                       localState.trimmed = false;\n\
         \x20                       syncWorkspaceStatus();\n\
         \x20                   }},\n\
         \x20                   onTrim() {{\n\
         \x20                       localState.trimmed = true;\n\
         \x20                       syncWorkspaceStatus();\n\
         \x20                   }},\n\
         \x20                   onVisibilityChange(visible) {{\n\
         \x20                       localState.visible = visible;\n\
         \x20                       syncWorkspaceStatus();\n\
         \x20                   }},\n\
         \x20                   signal: winSignal,\n\
         \x20               }});\n\
         \x20               if (visibility?.dispose) {{\n\
         \x20                   trackWindowDisposer(() => visibility.dispose());\n\
         \x20               }}\n\
         \n\
         \x20               if (typeof windowShell?.registerDrawerView === \"function\") {{\n\
         \x20                   trackWindowDisposer(\n\
         \x20                       windowShell.registerDrawerView(\"left\", {{\n\
         \x20                           icon: \"search\",\n\
         \x20                           id: \"filters\",\n\
         \x20                           order: 10,\n\
         \x20                           title: \"Filters\",\n\
         \x20                           mount(drawerContainer) {{\n\
         \x20                               const input = ui?.components?.createInput?.(doc, {{\n\
         \x20                                   onInput: (event) => {{\n\
         \x20                                       localState.filterText = event.target.value;\n\
         \x20                                       stateHandle?.markDirty?.();\n\
         \x20                                   }},\n\
         \x20                                   placeholder: \"Filter items...\",\n\
         \x20                                   signal: windowScope?.signal ?? winSignal,\n\
         \x20                                   type: \"search\",\n\
         \x20                                   value: localState.filterText,\n\
         \x20                               }});\n\
         \x20                               if (input) {{\n\
         \x20                                   drawerContainer.replaceChildren(input);\n\
         \x20                               }}\n\
         \x20                               return () => drawerContainer.replaceChildren();\n\
         \x20                           }},\n\
         \x20                       }})\n\
         \x20                   );\n\
         \x20               }}\n\
         \n\
         \x20               return () => {{\n\
         \x20                   densityListeners.delete(syncWorkspaceStatus);\n\
         \x20                   windowScope?.dispose();\n\
         \x20                   for (const disposeFn of windowDisposers) {{\n\
         \x20                       disposeFn();\n\
         \x20                   }}\n\
         \x20                   windowDisposers.length = 0;\n\
         \x20                   container.replaceChildren();\n\
         \x20               }};\n\
         \x20           }})\n\
         \x20       );\n\
         \x20   }}\n\
         \n\
         \x20   return {{\n\
         \x20       dispose() {{\n\
         \x20           pluginScope?.dispose();\n\
         \x20           for (const disposeFn of disposers) {{\n\
         \x20               disposeFn();\n\
         \x20           }}\n\
         \x20           disposers.length = 0;\n\
         \x20       }},\n\
         \x20   }};\n\
         }}\n\
         \n\
         function normalizeDensity(value) {{\n\
         \x20   return value === \"compact\" ? \"compact\" : \"comfortable\";\n\
         }}\n"
    );

    let settings_js = format!(
        "// SPDX-License-Identifier: GPL-3.0-or-later\n\
         // Copyright (C) 2026 Stratomicon Plugin Author\n\
         \n\
         /**\n\
          * Settings panel entry for `{id}`.\n\
          */\n\
         \n\
         /**\n\
          * Activates the settings slot for `{id}`.\n\
          * @param {{any}} context Host-supplied plugin context.\n\
          * @returns {{Promise<{{ dispose: () => void }}>}}\n\
          */\n\
         export async function activate(context) {{\n\
         \x20   const {{ config, documentObject, shell, signal, ui }} = context;\n\
         \x20   const doc = documentObject ?? globalThis.document;\n\
         \x20   if (signal?.aborted) {{\n\
         \x20       return {{ dispose() {{}} }};\n\
         \x20   }}\n\
         \x20   const pluginScope = ui?.dom?.createDisposableScope?.(signal) ?? null;\n\
         \x20   const disposers = [];\n\
         \x20   const trackDisposer = (disposer) => {{\n\
         \x20       if (typeof disposer !== \"function\") {{\n\
         \x20           return;\n\
         \x20       }}\n\
         \x20       if (pluginScope) {{\n\
         \x20           pluginScope.add(disposer);\n\
         \x20       }} else {{\n\
         \x20           disposers.push(disposer);\n\
         \x20       }}\n\
         \x20   }};\n\
         \n\
         \x20   if (typeof shell?.registerSettingsSection === \"function\") {{\n\
         \x20       trackDisposer(\n\
         \x20           shell.registerSettingsSection({{\n\
         \x20               id: \"settings\",\n\
         \x20               order: 50,\n\
         \x20               title: \"{name}\",\n\
         \x20               mount(container) {{\n\
         \x20                   const mountScope = ui?.dom?.createDisposableScope?.(signal) ?? null;\n\
         \x20                   let unmounted = false;\n\
         \x20                   let activeForm = null;\n\
         \n\
         \x20                   const isAlive = () =>\n\
         \x20                       !unmounted && !signal?.aborted && (mountScope ? mountScope.isAlive() : true);\n\
         \n\
         \x20                   const renderNote = (message) => {{\n\
         \x20                       const info = doc.createElement(\"p\");\n\
         \x20                       info.className = \"{id}-note\";\n\
         \x20                       info.textContent = message;\n\
         \x20                       container.replaceChildren(info);\n\
         \x20                   }};\n\
         \n\
         \x20                   if (typeof ui?.components?.createConfigForm !== \"function\") {{\n\
         \x20                       renderNote(\"Preferences persist in {id}::config inside config.nom.\");\n\
         \x20                       return () => {{\n\
         \x20                           unmounted = true;\n\
         \x20                           mountScope?.dispose();\n\
         \x20                           container.replaceChildren();\n\
         \x20                       }};\n\
         \x20                   }}\n\
         \n\
         \x20                   renderNote(\"Loading settings schema...\");\n\
         \x20                   void (async () => {{\n\
         \x20                       let activeSchema = null;\n\
         \x20                       try {{\n\
         \x20                           activeSchema = (await context.transport?.getActiveSchema?.()) ?? null;\n\
         \x20                       }} catch {{\n\
         \x20                           if (isAlive()) {{\n\
         \x20                               renderNote(\"Could not load settings schema.\");\n\
         \x20                           }}\n\
         \x20                           return;\n\
         \x20                       }}\n\
         \x20                       if (!isAlive()) {{\n\
         \x20                           return;\n\
         \x20                       }}\n\
         \x20                       const form = ui.components.createConfigForm(doc, {{\n\
         \x20                           activeSchema,\n\
         \x20                           bindConfig: config\n\
         \x20                               ? {{\n\
         \x20                                     config,\n\
         \x20                                     scope: {{ kind: \"plugin\", name: \"{id}\" }},\n\
         \x20                                 }}\n\
         \x20                               : undefined,\n\
         \x20                           directive: \"{id}::config\",\n\
         \x20                           emptyState: \"Preferences persist in {id}::config inside config.nom.\",\n\
         \x20                           showResetButton: true,\n\
         \x20                           signal: mountScope?.signal ?? signal,\n\
         \x20                       }});\n\
         \x20                       if (!isAlive()) {{\n\
         \x20                           form?.dispose?.();\n\
         \x20                           return;\n\
         \x20                       }}\n\
         \x20                       if (!form?.root) {{\n\
         \x20                           renderNote(\"Preferences persist in {id}::config inside config.nom.\");\n\
         \x20                           return;\n\
         \x20                       }}\n\
         \x20                       activeForm = form;\n\
         \x20                       container.replaceChildren(form.root);\n\
         \x20                   }})();\n\
         \n\
         \x20                   return () => {{\n\
         \x20                       unmounted = true;\n\
         \x20                       activeForm?.dispose?.();\n\
         \x20                       activeForm = null;\n\
         \x20                       mountScope?.dispose();\n\
         \x20                       container.replaceChildren();\n\
         \x20                   }};\n\
         \x20               }},\n\
         \x20           }})\n\
         \x20       );\n\
         \x20   }}\n\
         \n\
         \x20   return {{\n\
         \x20       dispose() {{\n\
         \x20           pluginScope?.dispose();\n\
         \x20           for (const disposeFn of disposers) {{\n\
         \x20               disposeFn();\n\
         \x20           }}\n\
         \x20           disposers.length = 0;\n\
         \x20       }},\n\
         \x20   }};\n\
         }}\n"
    );

    let test_js = starter_window_test_js(id, "../ui/window.js", true);

    vec![
        ("plugin.nom".to_owned(), manifest),
        (
            "rulesets/config.nom".to_owned(),
            starter_config_ruleset(ctx),
        ),
        ("ui/window.js".to_owned(), window_js),
        ("ui/settings.js".to_owned(), settings_js),
        ("ui/window.css".to_owned(), starter_window_css(id)),
        ("jsconfig.json".to_owned(), starter_jsconfig()),
        ("tests/plugin.test.mjs".to_owned(), test_js),
        (
            ".github/workflows/plugin-ci.yml".to_owned(),
            starter_ci_workflow(true),
        ),
    ]
}

/// Builds starter files for the `window-single` template (`window_mode single`).
fn build_window_single_files(ctx: &ScaffoldContext) -> Vec<(String, String)> {
    let id = &ctx.plugin_id;
    let name = escape_nom_string(&ctx.display_name);
    let ts = &ctx.timestamp;

    let manifest = format!(
        "NOM 1.0.0\n\
         \n\
         plugin {ent} {ts} {{\n\
         \x20   plugin_spec 0.5.0\n\
         \x20   id {id}\n\
         \x20   name \"{name}\"\n\
         \x20   version 0.1.0\n\
         \x20   description \"Single-window Tile Shell plugin for {name}.\"\n\
         \x20   origin external\n\
         \x20   permissions config:read config:write file:read\n\
         \n\
         \x20   ui {blk_ui} {ts} {{\n\
         \x20       entry \"ui/plugin.js\"\n\
         \x20       styles \"ui/plugin.css\"\n\
         \x20   }}\n\
         \n\
         \x20   ui_slot {slot_win} {ts} {{\n\
         \x20       id main\n\
         \x20       region window\n\
         \x20       title \"{name}\"\n\
         \x20       icon activity\n\
         \x20       window_mode single\n\
         \x20       min_width 320\n\
         \x20       min_height 220\n\
         \x20       order 40\n\
         \x20   }}\n\
         \n\
         \x20   ruleset_file {blk_rs} {ts} {{\n\
         \x20       path \"rulesets/config.nom\"\n\
         \x20   }}\n\
         \n\
         \x20   config_section {blk_cfg} {ts} {{\n\
         \x20       section config\n\
         \x20       tier_policy device_only\n\
         \x20       auto_form true\n\
         \x20       settings_title \"{name}\"\n\
         \x20       settings_order 50\n\
         \x20       description \"Device-local preferences for {name}.\"\n\
         \x20   }}\n\
         }}\n",
        ent = ctx.entity_id("manifest"),
        blk_ui = ctx.block_id("ui"),
        slot_win = ctx.block_id("slot-window"),
        blk_rs = ctx.block_id("ruleset-cfg"),
        blk_cfg = ctx.block_id("config-section"),
    );

    let plugin_js = format!(
        "// SPDX-License-Identifier: GPL-3.0-or-later\n\
         // Copyright (C) 2026 Stratomicon Plugin Author\n\
         \n\
         /**\n\
          * Single-window Tile Shell entry for `{id}`.\n\
          */\n\
         \n\
         /**\n\
          * Activates the single-window plugin.\n\
          * @param {{any}} context Host-supplied plugin context.\n\
          * @returns {{Promise<{{ dispose: () => void }}>}}\n\
          */\n\
         export async function activate(context) {{\n\
         \x20   const {{ documentObject, shell, signal, ui }} = context;\n\
         \x20   const doc = documentObject ?? globalThis.document;\n\
         \x20   if (signal?.aborted) {{\n\
         \x20       return {{ dispose() {{}} }};\n\
         \x20   }}\n\
         \x20   const pluginScope = ui?.dom?.createDisposableScope?.(signal) ?? null;\n\
         \x20   const disposers = [];\n\
         \x20   const trackDisposer = (disposer) => {{\n\
         \x20       if (typeof disposer !== \"function\") {{\n\
         \x20           return;\n\
         \x20       }}\n\
         \x20       if (pluginScope) {{\n\
         \x20           pluginScope.add(disposer);\n\
         \x20       }} else {{\n\
         \x20           disposers.push(disposer);\n\
         \x20       }}\n\
         \x20   }};\n\
         \n\
         \x20   let activeDensity = \"comfortable\";\n\
         \x20   const densityListeners = new Set();\n\
         \x20   trackDisposer(() => densityListeners.clear());\n\
         \n\
         \x20   const stopConfigWatch = context.config?.watch?.(\n\
         \x20       {{ kind: \"plugin\", name: \"{id}\" }},\n\
         \x20       (sectionValues) => {{\n\
         \x20           activeDensity = normalizeDensity(sectionValues?.density);\n\
         \x20           for (const listener of densityListeners) {{\n\
         \x20               listener(activeDensity);\n\
         \x20           }}\n\
         \x20       }},\n\
         \x20       {{ immediate: true }}\n\
         \x20   );\n\
         \x20   trackDisposer(stopConfigWatch);\n\
         \n\
         \x20   if (typeof shell?.mountWindowSlot === \"function\") {{\n\
         \x20       trackDisposer(\n\
         \x20           shell.mountWindowSlot(\"main\", (windowContext) => {{\n\
         \x20               const {{ container, signal: winSignal, windowShell }} = windowContext;\n\
         \x20               const windowScope = ui?.dom?.createDisposableScope?.(winSignal ?? signal) ?? null;\n\
         \x20               const windowDisposers = [];\n\
         \x20               const trackWindowDisposer = (disposer) => {{\n\
         \x20                   if (typeof disposer !== \"function\") {{\n\
         \x20                       return;\n\
         \x20                   }}\n\
         \x20                   if (windowScope) {{\n\
         \x20                       windowScope.add(disposer);\n\
         \x20                   }} else {{\n\
         \x20                       windowDisposers.push(disposer);\n\
         \x20                   }}\n\
         \x20               }};\n\
         \n\
         \x20               const localState = {{ compact: false, trimmed: false, visible: true }};\n\
         \x20               windowShell?.setTitle?.(\"{name}\");\n\
         \n\
         \x20               const stateHandle = windowShell?.registerStateProvider?.({{\n\
         \x20                   version: 1,\n\
         \x20                   capture() {{\n\
         \x20                       return {{ compact: localState.compact }};\n\
         \x20                   }},\n\
         \x20                   restore(entry) {{\n\
         \x20                       if (!entry || entry.version !== 1 || typeof entry.data?.compact !== \"boolean\") {{\n\
         \x20                           return false;\n\
         \x20                       }}\n\
         \x20                       localState.compact = entry.data.compact;\n\
         \x20                       return true;\n\
         \x20                   }},\n\
         \x20                   resetToDefault() {{\n\
         \x20                       localState.compact = false;\n\
         \x20                   }},\n\
         \x20               }});\n\
         \x20               if (stateHandle?.dispose) {{\n\
         \x20                   trackWindowDisposer(() => stateHandle.dispose());\n\
         \x20               }}\n\
         \n\
         \x20               const statusBadge = ui?.components?.createBadge?.(doc, {{\n\
         \x20                   label: \"Density: \" + activeDensity,\n\
         \x20                   tone: \"neutral\",\n\
         \x20               }});\n\
         \x20               const heading = doc.createElement(\"p\");\n\
         \x20               heading.className = \"{id}-note\";\n\
         \x20               const children = statusBadge ? [statusBadge, heading] : [heading];\n\
         \x20               const surface = ui?.components?.createSurface?.(doc, {{\n\
         \x20                   children,\n\
         \x20                   className: \"{id}-surface\",\n\
         \x20                   plane: \"workspace\",\n\
         \x20               }}) ?? heading;\n\
         \n\
         \x20               const syncToolStatus = () => {{\n\
         \x20                   surface.setAttribute?.(\"data-density\", activeDensity);\n\
         \x20                   if (statusBadge) {{\n\
         \x20                       statusBadge.textContent = localState.trimmed\n\
         \x20                           ? \"Paused\"\n\
         \x20                           : \"Density: \" + activeDensity;\n\
         \x20                   }}\n\
         \x20                   heading.textContent = localState.trimmed\n\
         \x20                       ? \"{name} single-window tool paused while hidden.\"\n\
         \x20                       : \"{name} single-window tool is active (\" + activeDensity + \" density).\";\n\
         \x20               }};\n\
         \n\
         \x20               syncToolStatus();\n\
         \x20               densityListeners.add(syncToolStatus);\n\
         \x20               container.replaceChildren(surface);\n\
         \n\
         \x20               const visibility = ui?.dom?.observeTileVisibility?.(container, {{\n\
         \x20                   onRestore() {{\n\
         \x20                       localState.trimmed = false;\n\
         \x20                       syncToolStatus();\n\
         \x20                   }},\n\
         \x20                   onTrim() {{\n\
         \x20                       localState.trimmed = true;\n\
         \x20                       syncToolStatus();\n\
         \x20                   }},\n\
         \x20                   onVisibilityChange(visible) {{\n\
         \x20                       localState.visible = visible;\n\
         \x20                       syncToolStatus();\n\
         \x20                   }},\n\
         \x20                   signal: winSignal,\n\
         \x20               }});\n\
         \x20               if (visibility?.dispose) {{\n\
         \x20                   trackWindowDisposer(() => visibility.dispose());\n\
         \x20               }}\n\
         \n\
         \x20               return () => {{\n\
         \x20                   densityListeners.delete(syncToolStatus);\n\
         \x20                   windowScope?.dispose();\n\
         \x20                   for (const disposeFn of windowDisposers) {{\n\
         \x20                       disposeFn();\n\
         \x20                   }}\n\
         \x20                   windowDisposers.length = 0;\n\
         \x20                   container.replaceChildren();\n\
         \x20               }};\n\
         \x20           }})\n\
         \x20       );\n\
         \x20   }}\n\
         \n\
         \x20   return {{\n\
         \x20       dispose() {{\n\
         \x20           pluginScope?.dispose();\n\
         \x20           for (const disposeFn of disposers) {{\n\
         \x20               disposeFn();\n\
         \x20           }}\n\
         \x20           disposers.length = 0;\n\
         \x20       }},\n\
         \x20   }};\n\
         }}\n\
         \n\
         function normalizeDensity(value) {{\n\
         \x20   return value === \"compact\" ? \"compact\" : \"comfortable\";\n\
         }}\n"
    );

    let test_js = starter_window_test_js(id, "../ui/plugin.js", false);

    vec![
        ("plugin.nom".to_owned(), manifest),
        (
            "rulesets/config.nom".to_owned(),
            starter_config_ruleset(ctx),
        ),
        ("ui/plugin.js".to_owned(), plugin_js),
        ("ui/plugin.css".to_owned(), starter_window_css(id)),
        ("jsconfig.json".to_owned(), starter_jsconfig()),
        ("tests/plugin.test.mjs".to_owned(), test_js),
        (
            ".github/workflows/plugin-ci.yml".to_owned(),
            starter_ci_workflow(true),
        ),
    ]
}

/// Converts a hyphenated lowercase plugin ID into a Sentence-case display name.
fn default_sentence_case_name(plugin_id: &str) -> String {
    let mut output = String::with_capacity(plugin_id.len());
    for (index, ch) in plugin_id.chars().enumerate() {
        if ch == '-' {
            output.push(' ');
        } else if index == 0 {
            output.push(ch.to_ascii_uppercase());
        } else {
            output.push(ch);
        }
    }
    output
}

/// Verifies `target_dir` does not point to a symlink/file and is empty unless `force` is set.
fn ensure_target_directory_ready(target_dir: &Path, force: bool) -> Result<(), String> {
    match fs::symlink_metadata(target_dir) {
        Ok(meta) => {
            if is_symlink_or_reparse(&meta) || !meta.is_dir() {
                return Err("Target path already exists and is not a regular directory.".to_owned());
            }
            if !force {
                let mut entries = fs::read_dir(target_dir)
                    .map_err(|error| format!("Cannot read target directory: {error}"))?;
                if entries.next().is_some() {
                    return Err(
                        "Target directory is not empty; pass --force to overwrite.".to_owned()
                    );
                }
            }
            Ok(())
        }
        Err(error) if error.kind() == ErrorKind::NotFound => fs::create_dir_all(target_dir)
            .map_err(|create_err| format!("Cannot create target directory: {create_err}")),
        Err(error) => Err(format!("Cannot inspect target directory: {error}")),
    }
}

/// Escapes double quotes and backslashes for embedding inside a `NOM Base 1.0.0` quoted string.
fn escape_nom_string(raw: &str) -> String {
    let mut escaped = String::with_capacity(raw.len());
    for ch in raw.chars() {
        match ch {
            '\\' => escaped.push_str("\\\\"),
            '"' => escaped.push_str("\\\""),
            other => escaped.push(other),
        }
    }
    escaped
}

/// Builds a minimal `GitHub` Actions CI workflow snippet checking and packing the plugin.
fn starter_ci_workflow(has_js_tests: bool) -> String {
    let node_step = if has_js_tests {
        "      - name: Run plugin tests\n\
         \x20       run: node --test --test-force-exit --test-timeout=30000 tests\n"
    } else {
        ""
    };
    format!(
        "name: Plugin CI\n\
         \n\
         on:\n\
         \x20 push:\n\
         \x20 pull_request:\n\
         \n\
         # Reusable Stratomicon CI alternative (pin `<X.Y.Z>` to a release tag without leading `v`):\n\
         #   jobs:\n\
         #     verify:\n\
         #       uses: akjir/stratomicon/.github/workflows/plugin-verify.yml@<X.Y.Z>\n\
         #       with:\n\
         #         plugin_dir: \".\"\n\
         #         stratomicon_ref: \"<X.Y.Z>\"\n\
         \n\
         jobs:\n\
         \x20 verify:\n\
         \x20   runs-on: ubuntu-latest\n\
         \x20   timeout-minutes: 10\n\
         \x20   steps:\n\
         \x20     - uses: actions/checkout@v7\n\
         {node_step}\
         \x20     - name: Check and pack plugin\n\
         \x20       run: |\n\
         \x20         strat-plugin check .\n\
         \x20         strat-plugin pack .\n"
    )
}

/// Builds a starter `STRAT-RULESET 0.5.0` configuration block schema (`<id>::config`).
fn starter_config_ruleset(ctx: &ScaffoldContext) -> String {
    let id = &ctx.plugin_id;
    let name = escape_nom_string(&ctx.display_name);
    let ts = &ctx.timestamp;
    format!(
        "NOM 1.0.0\n\
         \n\
         ruleset {ent} {ts} {{\n\
         \x20   ruleset_spec 0.5.0\n\
         \x20   version 0.1.0\n\
         \x20   namespace {id}\n\
         \x20   description \"Declarative configuration schema for {name}.\"\n\
         \n\
         \x20   block_rule {blk} {ts} {{\n\
         \x20       directive {id}::config\n\
         \x20       applies_to config\n\
         \x20       description \"Persisted display preferences for {name}.\"\n\
         \x20       unknown_fields reject\n\
         \n\
         \x20       field density {{\n\
         \x20           name density\n\
         \x20           cardinality 0 1\n\
         \x20           description \"Preferred layout density.\"\n\
         \x20           arg 1 {{\n\
         \x20               type enum\n\
         \x20               values compact comfortable\n\
         \x20               default comfortable\n\
         \x20           }}\n\
         \x20       }}\n\
         \x20   }}\n\
         }}\n",
        ent = ctx.entity_id("ruleset-config"),
        blk = ctx.block_id("rule-config"),
    )
}

/// Builds a minimal starter `jsconfig.json` for JSDoc/IDE type checking.
fn starter_jsconfig() -> String {
    "{\n\
     \x20   \"compilerOptions\": {\n\
     \x20       \"allowJs\": true,\n\
     \x20       \"checkJs\": true,\n\
     \x20       \"module\": \"ES2022\",\n\
     \x20       \"moduleResolution\": \"bundler\",\n\
     \x20       \"noEmit\": true,\n\
     \x20       \"noImplicitAny\": false,\n\
     \x20       \"strict\": false,\n\
     \x20       \"target\": \"ES2022\"\n\
     \x20   },\n\
     \x20   \"include\": [\n\
     \x20       \"ui/**/*.js\"\n\
     \x20   ]\n\
     }\n"
    .to_owned()
}

/// Builds starter Tier-2 CSS tokens stylesheet for Tile Window templates.
fn starter_window_css(plugin_id: &str) -> String {
    format!(
        "/* Tier 2 themed styles for {plugin_id} */\n\
         \n\
         .{plugin_id}-surface {{\n\
         \x20   display: flex;\n\
         \x20   flex-direction: column;\n\
         \x20   gap: 10px;\n\
         \x20   padding: 14px;\n\
         \x20   border: 1px solid var(--border);\n\
         \x20   border-radius: var(--radius);\n\
         \x20   background: var(--surface-alt);\n\
         \x20   color: var(--text);\n\
         }}\n\
         \n\
         .{plugin_id}-surface[data-density=\"compact\"] {{\n\
         \x20   gap: 6px;\n\
         \x20   padding: 8px;\n\
         }}\n\
         \n\
         .{plugin_id}-note {{\n\
         \x20   margin: 0;\n\
         \x20   color: var(--text-muted);\n\
         }}\n"
    )
}

/// Builds a starter Node `node:test` file verifying `activate` mounts and disposes cleanly.
fn starter_window_test_js(
    plugin_id: &str,
    module_rel: &str,
    include_settings_test: bool,
) -> String {
    let settings_import = if include_settings_test {
        "import { activate as activateSettings } from \"../ui/settings.js\";\n"
    } else {
        ""
    };
    let settings_test = if include_settings_test {
        format!(
            "\n\
             test(\"{plugin_id} settings activate registers and disposes section\", async () => {{\n\
             \x20   const registeredIds = [];\n\
             \x20   let disposedCount = 0;\n\
             \x20   const handle = await activateSettings({{\n\
             \x20       shell: {{\n\
             \x20           registerSettingsSection(spec) {{\n\
             \x20               registeredIds.push(spec.id);\n\
             \x20               return () => {{\n\
             \x20                   disposedCount += 1;\n\
             \x20               }};\n\
             \x20           }},\n\
             \x20       }},\n\
             \x20   }});\n\
             \x20   assert.deepEqual(registeredIds, [\"settings\"]);\n\
             \x20   handle.dispose();\n\
             \x20   assert.equal(disposedCount, 1);\n\
             }});\n"
        )
    } else {
        String::new()
    };
    format!(
        "// SPDX-License-Identifier: GPL-3.0-or-later\n\
         // Copyright (C) 2026 Stratomicon Plugin Author\n\
         \n\
         import assert from \"node:assert/strict\";\n\
         import test from \"node:test\";\n\
         \n\
         import {{ activate }} from \"{module_rel}\";\n\
         {settings_import}\n\
         test(\"{plugin_id} activate mounts and disposes window slot\", async () => {{\n\
         \x20   const mountedSlots = [];\n\
         \x20   let disposedCount = 0;\n\
         \x20   let unwatchedCount = 0;\n\
         \x20   const handle = await activate({{\n\
         \x20       config: {{\n\
         \x20           watch(_scope, _callback) {{\n\
         \x20               return () => {{\n\
         \x20                   unwatchedCount += 1;\n\
         \x20               }};\n\
         \x20           }},\n\
         \x20       }},\n\
         \x20       shell: {{\n\
         \x20           mountWindowSlot(slotId) {{\n\
         \x20               mountedSlots.push(slotId);\n\
         \x20               return () => {{\n\
         \x20                   disposedCount += 1;\n\
         \x20               }};\n\
         \x20           }},\n\
         \x20       }},\n\
         \x20   }});\n\
         \x20   assert.deepEqual(mountedSlots, [\"main\"]);\n\
         \x20   handle.dispose();\n\
         \x20   assert.equal(disposedCount, 1);\n\
         \x20   assert.equal(unwatchedCount, 1);\n\
         }});\n\
         {settings_test}\n\
         // Optional full-sandbox integration test using the Stratomicon Plugin Dev SDK:\n\
         // import {{ createPluginTestHost }} from \"<sdk-dir>/test-host/index.mjs\";\n\
         // test(\"{plugin_id} mounts inside the Tile Shell sandbox\", async (t) => {{\n\
         //     const host = await createPluginTestHost({{ pluginDir: \".\", testContext: t }});\n\
         //     const win = await host.mountWindow(\"main\");\n\
         //     assert.equal(typeof win.windowId, \"string\");\n\
         // }});\n"
    )
}

/// Validates a custom `--name` display title against manifest and view title bounds.
fn validate_display_name(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.chars().count() > 100 {
        return Err("Plugin display name must be 1 to 100 characters.".to_owned());
    }
    if trimmed.bytes().any(|byte| byte < 0x20 || byte == 0x7F) {
        return Err("Plugin display name must not contain control characters.".to_owned());
    }
    Ok(trimmed.to_owned())
}

/// Writes one scaffold file under `target_dir`, creating parent directories cleanly.
fn write_scaffold_file(
    target_dir: &Path,
    relative_path: &str,
    content: &str,
) -> Result<(), String> {
    let full_path = target_dir.join(relative_path);
    if let Some(parent) = full_path.parent() {
        fs::create_dir_all(parent)
            .map_err(|error| format!("Cannot create directory for `{relative_path}`: {error}"))?;
    }
    fs::write(&full_path, content.as_bytes())
        .map_err(|error| format!("Cannot write `{relative_path}`: {error}"))
}
