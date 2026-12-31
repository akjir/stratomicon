// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Top-level `STRAT-PLUGIN 0.5.0` `plugin.nom` manifest decoder built directly on `NOM Base 1.0.0`.

use std::collections::HashSet;

use stratomicon_library::semver::SemVer;
use stratomicon_library::{parse_nom_base_str, ArgumentToken, BlockMember, BlockNode, FieldNode};

use crate::error::{self, PluginError};
use crate::manifest::blocks;
use crate::manifest::types::{
    BlockHandlerSpec, ConfigSectionSpec, EntityHandlerSpec, FileHandlerSpec, LinkHandlerSpec,
    PluginManifest, PluginOrigin, PluginPermission, RulesetDeclSpec, ThumbnailProviderSpec,
    UiSlotSpec, UiSpec, VaultSeedSpec, ViewDeclSpec, WasmSpec, MAX_MANIFEST_BLOCK_HANDLERS,
    MAX_MANIFEST_BYTES, MAX_MANIFEST_CONFIG_SECTIONS, MAX_MANIFEST_DEPENDENCIES,
    MAX_MANIFEST_DESCRIPTION_SCALARS, MAX_MANIFEST_ENTITY_HANDLERS, MAX_MANIFEST_FILE_HANDLERS,
    MAX_MANIFEST_GLOBAL_DOMAINS, MAX_MANIFEST_LINK_HANDLERS, MAX_MANIFEST_NAME_SCALARS,
    MAX_MANIFEST_PERMISSIONS, MAX_MANIFEST_RULESETS, MAX_MANIFEST_THUMBNAIL_PROVIDERS,
    MAX_MANIFEST_UI_SLOTS, MAX_MANIFEST_VAULT_SEEDS, MAX_MANIFEST_VIEWS, PLUGIN_SPEC_VERSION,
};
use crate::manifest::validate;
use crate::sync_contract::SyncRuleSpec;

/// Seen-field bitflags for top-level direct fields inside `plugin`.
const SEEN_DESCRIPTION: u16 = 1 << 0;
const SEEN_GLOBAL_READ_DOMAINS: u16 = 1 << 8;
const SEEN_GLOBAL_WRITE_DOMAINS: u16 = 1 << 10;
const SEEN_ID: u16 = 1 << 1;
const SEEN_NAME: u16 = 1 << 2;
const SEEN_ORIGIN: u16 = 1 << 3;
const SEEN_PERMISSIONS: u16 = 1 << 4;
const SEEN_PLUGIN_SPEC: u16 = 1 << 5;
const SEEN_REQUIRED: u16 = 1 << 6;
const SEEN_REQUIRES: u16 = 1 << 9;
const SEEN_VERSION: u16 = 1 << 7;

const _: () =
    assert!(SEEN_GLOBAL_READ_DOMAINS != 0 && SEEN_GLOBAL_WRITE_DOMAINS != 0 && SEEN_REQUIRES != 0);

/// Lightweight validated identity metadata extracted from Layer 1 `NOM Base 1.0.0` `plugin.nom`
/// text when full `plugin_spec 0.5.0` manifest decoding fails, used exclusively to classify
/// strictly older superseded packages during resilient external discovery.
#[derive(Clone, Debug, Eq, PartialEq)]
pub(crate) struct ManifestIdentityHint {
    /// Validated lowercase plugin identifier (`id`).
    pub(crate) id: String,
    /// Optional declared `origin` token (`core` or `external`) when parseable.
    pub(crate) origin: Option<PluginOrigin>,
    /// True when the manifest declares any Core-only directive (`required true`, `vault_seed`, etc.).
    pub(crate) uses_core_only: bool,
    /// Parsed `SemVer` 2.0.0 version (`version`).
    pub(crate) version: SemVer,
    /// Raw validated `SemVer` 2.0.0 version string (`version`).
    pub(crate) version_raw: String,
}

/// Internal accumulator populated while decoding a `NOM Base 1.0.0` `plugin` Entity.
struct ManifestBuilder {
    block_handlers: Vec<BlockHandlerSpec>,
    config_sections: Vec<ConfigSectionSpec>,
    description: String,
    entity_handlers: Vec<EntityHandlerSpec>,
    entity_id: String,
    file_handlers: Vec<FileHandlerSpec>,
    global_read_domains: Vec<String>,
    global_write_domains: Vec<String>,
    id: Option<String>,
    link_handlers: Vec<LinkHandlerSpec>,
    name: Option<String>,
    origin: Option<PluginOrigin>,
    parsed_version: Option<SemVer>,
    permissions: Vec<PluginPermission>,
    plugin_spec: Option<String>,
    required: bool,
    requires: Vec<String>,
    rulesets: Vec<RulesetDeclSpec>,
    seen_fields: u16,
    sync: Option<SyncRuleSpec>,
    thumbnail_providers: Vec<ThumbnailProviderSpec>,
    ui: Option<UiSpec>,
    ui_slots: Vec<UiSlotSpec>,
    vault_seeds: Vec<VaultSeedSpec>,
    version: Option<String>,
    views: Vec<ViewDeclSpec>,
    wasm: Option<WasmSpec>,
}

impl ManifestBuilder {
    /// Creates an empty manifest builder anchored to `entity_id`.
    const fn new(entity_id: String) -> Self {
        Self {
            block_handlers: Vec::new(),
            config_sections: Vec::new(),
            description: String::new(),
            entity_handlers: Vec::new(),
            entity_id,
            file_handlers: Vec::new(),
            global_read_domains: Vec::new(),
            global_write_domains: Vec::new(),
            id: None,
            link_handlers: Vec::new(),
            name: None,
            origin: None,
            parsed_version: None,
            permissions: Vec::new(),
            plugin_spec: None,
            required: false,
            requires: Vec::new(),
            rulesets: Vec::new(),
            seen_fields: 0,
            sync: None,
            thumbnail_providers: Vec::new(),
            ui: None,
            ui_slots: Vec::new(),
            vault_seeds: Vec::new(),
            version: None,
            views: Vec::new(),
            wasm: None,
        }
    }

    /// Applies one direct Entity Field (`depth == 1`) inside `plugin <entity_id> <modified>`.
    fn apply_direct_field(&mut self, field: &FieldNode) -> Result<(), PluginError> {
        let line = field.location().line;
        match field.name.as_str() {
            "plugin_spec" | "id" | "name" | "version" => self.apply_identity_field(field),
            "origin" => {
                blocks::mark_unique_field(&mut self.seen_fields, SEEN_ORIGIN, "origin", line)?;
                let raw = blocks::single_bare_argument(field)?;
                self.origin = Some(
                    PluginOrigin::from_str_name(raw)
                        .ok_or(PluginError::ManifestInvalidValue { line })?,
                );
                Ok(())
            }
            "description" => {
                blocks::mark_unique_field(
                    &mut self.seen_fields,
                    SEEN_DESCRIPTION,
                    "description",
                    line,
                )?;
                let raw = blocks::single_quoted_argument(field)?;
                validate::validate_non_empty_text(raw, MAX_MANIFEST_DESCRIPTION_SCALARS, line)?;
                raw.clone_into(&mut self.description);
                Ok(())
            }
            "required" => {
                blocks::mark_unique_field(&mut self.seen_fields, SEEN_REQUIRED, "required", line)?;
                self.required = blocks::parse_bool_argument(field)?;
                Ok(())
            }
            "requires" => {
                blocks::mark_unique_field(&mut self.seen_fields, SEEN_REQUIRES, "requires", line)?;
                self.requires = parse_requires_field(field)?;
                Ok(())
            }
            "global_read_domains" => {
                blocks::mark_unique_field(
                    &mut self.seen_fields,
                    SEEN_GLOBAL_READ_DOMAINS,
                    "global_read_domains",
                    line,
                )?;
                self.global_read_domains =
                    parse_global_domains_field(field, validate::global_read_domain_bit)?;
                Ok(())
            }
            "global_write_domains" => {
                blocks::mark_unique_field(
                    &mut self.seen_fields,
                    SEEN_GLOBAL_WRITE_DOMAINS,
                    "global_write_domains",
                    line,
                )?;
                self.global_write_domains =
                    parse_global_domains_field(field, validate::global_write_domain_bit)?;
                Ok(())
            }
            "permissions" => {
                blocks::mark_unique_field(
                    &mut self.seen_fields,
                    SEEN_PERMISSIONS,
                    "permissions",
                    line,
                )?;
                self.permissions = parse_permissions_field(field)?;
                Ok(())
            }
            other => Err(PluginError::ManifestUnexpectedDirective {
                directive: other.to_owned(),
                line,
            }),
        }
    }

    /// Applies required identity fields (`plugin_spec`, `id`, `name`, `version`).
    fn apply_identity_field(&mut self, field: &FieldNode) -> Result<(), PluginError> {
        let line = field.location().line;
        match field.name.as_str() {
            "plugin_spec" => {
                blocks::mark_unique_field(
                    &mut self.seen_fields,
                    SEEN_PLUGIN_SPEC,
                    "plugin_spec",
                    line,
                )?;
                let raw = blocks::single_bare_argument(field).map_err(|_| {
                    PluginError::UnsupportedPluginSpec {
                        found: summarize_spec_field_arguments(field),
                        line,
                    }
                })?;
                if raw != PLUGIN_SPEC_VERSION {
                    return Err(PluginError::UnsupportedPluginSpec {
                        found: error::sanitize_spec_token(raw),
                        line,
                    });
                }
                self.plugin_spec = Some(raw.to_owned());
            }
            "id" => {
                blocks::mark_unique_field(&mut self.seen_fields, SEEN_ID, "id", line)?;
                let raw = blocks::single_bare_argument(field)
                    .map_err(|_| PluginError::InvalidIdentifier)?;
                if !validate::is_valid_plugin_identifier(raw) {
                    return Err(PluginError::InvalidIdentifier);
                }
                self.id = Some(raw.to_owned());
            }
            "name" => {
                blocks::mark_unique_field(&mut self.seen_fields, SEEN_NAME, "name", line)?;
                let raw = blocks::single_quoted_argument(field)?;
                validate::validate_non_blank_text(raw, MAX_MANIFEST_NAME_SCALARS, line)?;
                self.name = Some(raw.to_owned());
            }
            "version" => {
                blocks::mark_unique_field(&mut self.seen_fields, SEEN_VERSION, "version", line)?;
                let raw =
                    blocks::single_bare_argument(field).map_err(|_| PluginError::InvalidVersion)?;
                self.parsed_version =
                    Some(SemVer::parse(raw).map_err(|_| PluginError::InvalidVersion)?);
                self.version = Some(raw.to_owned());
            }
            other => {
                return Err(PluginError::ManifestUnexpectedDirective {
                    directive: other.to_owned(),
                    line,
                });
            }
        }
        Ok(())
    }

    /// Applies one Top-Level Block (`depth == 2`) inside `plugin`.
    fn apply_top_level_block(&mut self, block: &BlockNode) -> Result<(), PluginError> {
        let line = block.location().line;
        match block.directive.as_str() {
            "ui" => set_singleton_block(&mut self.ui, "ui", line, || blocks::parse_ui_block(block)),
            "wasm" => set_singleton_block(&mut self.wasm, "wasm", line, || {
                blocks::parse_wasm_block(block)
            }),
            "sync" => set_singleton_block(&mut self.sync, "sync", line, || {
                blocks::parse_sync_block(block)
            }),
            "ui_slot" => push_bounded_block(&mut self.ui_slots, MAX_MANIFEST_UI_SLOTS, || {
                blocks::parse_ui_slot_block(block)
            }),
            "file_handler" => {
                push_bounded_block(&mut self.file_handlers, MAX_MANIFEST_FILE_HANDLERS, || {
                    blocks::parse_file_handler_block(block)
                })
            }
            "link_handler" => {
                push_bounded_block(&mut self.link_handlers, MAX_MANIFEST_LINK_HANDLERS, || {
                    blocks::parse_link_handler_block(block)
                })
            }
            "thumbnail_provider" => push_bounded_block(
                &mut self.thumbnail_providers,
                MAX_MANIFEST_THUMBNAIL_PROVIDERS,
                || blocks::parse_thumbnail_provider_block(block),
            ),
            "entity_handler" => push_bounded_block(
                &mut self.entity_handlers,
                MAX_MANIFEST_ENTITY_HANDLERS,
                || blocks::parse_entity_handler_block(block),
            ),
            "block_handler" => push_bounded_block(
                &mut self.block_handlers,
                MAX_MANIFEST_BLOCK_HANDLERS,
                || blocks::parse_block_handler_block(block),
            ),
            "ruleset_file" => push_bounded_block(&mut self.rulesets, MAX_MANIFEST_RULESETS, || {
                blocks::parse_ruleset_file_block(block)
            }),
            "config_section" => push_bounded_block(
                &mut self.config_sections,
                MAX_MANIFEST_CONFIG_SECTIONS,
                || blocks::parse_config_section_block(block),
            ),
            "vault_seed" => {
                push_bounded_block(&mut self.vault_seeds, MAX_MANIFEST_VAULT_SEEDS, || {
                    blocks::parse_vault_seed_block(block)
                })
            }
            "view_file" => push_bounded_block(&mut self.views, MAX_MANIFEST_VIEWS, || {
                blocks::parse_view_file_block(block)
            }),
            other => Err(PluginError::ManifestUnexpectedDirective {
                directive: other.to_owned(),
                line,
            }),
        }
    }

    /// Finalizes and validates the constructed [`PluginManifest`] and returns its parsed version.
    fn build(self, entity_line: usize) -> Result<(PluginManifest, SemVer), PluginError> {
        let plugin_spec = self.plugin_spec.ok_or(PluginError::UnsupportedPluginSpec {
            found: None,
            line: entity_line,
        })?;
        let id = self
            .id
            .ok_or(PluginError::ManifestMissingField { field: "id" })?;
        let name = self
            .name
            .ok_or(PluginError::ManifestMissingField { field: "name" })?;
        let version = self
            .version
            .ok_or(PluginError::ManifestMissingField { field: "version" })?;
        let parsed_version = self
            .parsed_version
            .ok_or(PluginError::ManifestMissingField { field: "version" })?;
        let origin = self
            .origin
            .ok_or(PluginError::ManifestMissingField { field: "origin" })?;

        let manifest = PluginManifest {
            block_handlers: self.block_handlers,
            config_sections: self.config_sections,
            description: self.description,
            entity_handlers: self.entity_handlers,
            entity_id: self.entity_id,
            file_handlers: self.file_handlers,
            global_read_domains: self.global_read_domains,
            global_write_domains: self.global_write_domains,
            id,
            link_handlers: self.link_handlers,
            name,
            origin,
            permissions: self.permissions,
            plugin_spec,
            required: self.required,
            requires: self.requires,
            rulesets: self.rulesets,
            sync: self.sync,
            thumbnail_providers: self.thumbnail_providers,
            ui: self.ui,
            ui_slots: self.ui_slots,
            vault_seeds: self.vault_seeds,
            version,
            views: self.views,
            wasm: self.wasm,
        };
        manifest.validate_with_parsed_version()?;
        Ok((manifest, parsed_version))
    }
}

/// Parses a `STRAT-PLUGIN 0.5.0` `plugin.nom` file using `NOM Base 1.0.0` into a validated [`PluginManifest`].
///
/// # Errors
///
/// Returns [`PluginError`] when size limits, Layer 1 `NOM Base 1.0.0` parsing, manifest framing,
/// relative paths, bounds, or semantic invariants fail.
pub fn parse_plugin_manifest(source: &str) -> Result<PluginManifest, PluginError> {
    parse_plugin_manifest_with_version(source).map(|(manifest, _)| manifest)
}

/// Parses a `STRAT-PLUGIN 0.5.0` `plugin.nom` file returning both the validated [`PluginManifest`]
/// and its pre-parsed [`SemVer`] so callers avoid redundant version parsing.
pub(crate) fn parse_plugin_manifest_with_version(
    source: &str,
) -> Result<(PluginManifest, SemVer), PluginError> {
    if source.len() > MAX_MANIFEST_BYTES {
        return Err(PluginError::ManifestFileTooLarge {
            length: source.len(),
            max_length: MAX_MANIFEST_BYTES,
        });
    }

    let file_node = parse_nom_base_str(source)?;
    let entity = &file_node.entity;
    let entity_line = entity.location().line;
    if entity.directive != "plugin" {
        return Err(PluginError::ManifestInvalidEntity { line: entity_line });
    }
    if !entity.attributes.is_empty() {
        return Err(PluginError::ManifestInvalidValue { line: entity_line });
    }

    let mut builder = ManifestBuilder::new(entity.id.clone());
    for field in &entity.fields {
        builder.apply_direct_field(field)?;
    }
    for block in &entity.blocks {
        if !block.attributes.is_empty() {
            return Err(PluginError::ManifestInvalidValue {
                line: block.location().line,
            });
        }
        builder.apply_top_level_block(block)?;
    }
    builder.build(entity_line)
}

/// Performs a pure Layer 1 `NOM Base 1.0.0` metadata peek on raw `plugin.nom` text already loaded
/// within [`MAX_MANIFEST_BYTES`], extracting validated `(id, version)` and Core-only flags when
/// unambiguously present.
///
/// Returns `None` when the text exceeds size bounds, fails Layer 1 parsing, is not a `plugin`
/// entity, omits or duplicates `id`/`version`, or declares an invalid identifier or `SemVer`.
pub(crate) fn peek_manifest_identity(source: &str) -> Option<ManifestIdentityHint> {
    if source.len() > MAX_MANIFEST_BYTES {
        return None;
    }
    let file_node = parse_nom_base_str(source).ok()?;
    let entity = &file_node.entity;
    if entity.directive != "plugin" {
        return None;
    }

    let mut id: Option<String> = None;
    let mut origin: Option<PluginOrigin> = None;
    let mut uses_core_only = entity.blocks.iter().any(|block| {
        block.directive == "vault_seed"
            || (block.directive == "ui_slot"
                && block.children.iter().any(|member| {
                    matches!(
                        member,
                        BlockMember::Field(field)
                            if field.name == "placement"
                                && matches!(
                                    field.arguments.as_slice(),
                                    [ArgumentToken::BareWord(word)] if word == "bottom"
                                )
                    )
                }))
    });
    let mut version: Option<(SemVer, String)> = None;

    for field in &entity.fields {
        match field.name.as_str() {
            "id" => {
                if id.is_some() {
                    return None;
                }
                let raw = blocks::single_bare_argument(field).ok()?;
                if !validate::is_valid_plugin_identifier(raw) {
                    return None;
                }
                id = Some(raw.to_owned());
            }
            "version" => {
                if version.is_some() {
                    return None;
                }
                let raw = blocks::single_bare_argument(field).ok()?;
                let parsed = SemVer::parse(raw).ok()?;
                version = Some((parsed, raw.to_owned()));
            }
            "origin" => {
                if origin.is_some() {
                    uses_core_only = true;
                } else if let Ok(raw) = blocks::single_bare_argument(field) {
                    let parsed_origin = PluginOrigin::from_str_name(raw);
                    if parsed_origin == Some(PluginOrigin::Core) {
                        uses_core_only = true;
                    }
                    origin = parsed_origin;
                }
            }
            "required" => {
                if blocks::parse_bool_argument(field).unwrap_or(false) {
                    uses_core_only = true;
                }
            }
            "global_read_domains" | "global_write_domains" => {
                uses_core_only = true;
            }
            "permissions"
                if field.arguments.iter().any(|token| {
                    matches!(
                        token,
                        ArgumentToken::BareWord(name)
                            if PluginPermission::from_str_name(name)
                                .is_some_and(PluginPermission::is_core_only)
                    )
                }) =>
            {
                uses_core_only = true;
            }
            _ => {}
        }
    }

    let id = id?;
    let (parsed_version, version_raw) = version?;
    Some(ManifestIdentityHint {
        id,
        origin,
        uses_core_only,
        version: parsed_version,
        version_raw,
    })
}

/// Formats a bounded sanitized summary of malformed `plugin_spec` arguments for error reporting.
fn summarize_spec_field_arguments(field: &FieldNode) -> Option<String> {
    let first = field.arguments.first()?;
    error::sanitize_spec_token(first.as_str())
}

/// Parses a Core-only `global_read_domains` or `global_write_domains` multi-argument `BareWord`
/// field enforcing bounds, closed allowlist membership, and uniqueness.
fn parse_global_domains_field(
    field: &FieldNode,
    domain_bit: fn(&str) -> Option<u8>,
) -> Result<Vec<String>, PluginError> {
    let line = field.location().line;
    if field.arguments.is_empty() {
        return Err(PluginError::ManifestInvalidValue { line });
    }
    if field.arguments.len() > MAX_MANIFEST_GLOBAL_DOMAINS {
        return Err(PluginError::ManifestLimitExceeded {
            limit: MAX_MANIFEST_GLOBAL_DOMAINS,
        });
    }
    let mut parsed = Vec::with_capacity(field.arguments.len());
    let mut seen_mask: u8 = 0;
    for token in &field.arguments {
        let ArgumentToken::BareWord(raw) = token else {
            return Err(PluginError::ManifestInvalidValue { line });
        };
        let Some(bit) = domain_bit(raw) else {
            return Err(PluginError::ManifestInvalidValue { line });
        };
        if (seen_mask & bit) != 0 {
            return Err(PluginError::ManifestInvalidValue { line });
        }
        seen_mask |= bit;
        parsed.push(raw.clone());
    }
    Ok(parsed)
}

/// Parses a `permissions` multi-argument `BareWord` field enforcing bounds and uniqueness.
fn parse_permissions_field(field: &FieldNode) -> Result<Vec<PluginPermission>, PluginError> {
    let line = field.location().line;
    if field.arguments.len() > MAX_MANIFEST_PERMISSIONS {
        return Err(PluginError::ManifestLimitExceeded {
            limit: MAX_MANIFEST_PERMISSIONS,
        });
    }
    let mut parsed = Vec::with_capacity(field.arguments.len());
    let mut seen_mask: u32 = 0;
    for token in &field.arguments {
        let ArgumentToken::BareWord(raw) = token else {
            return Err(PluginError::ManifestInvalidValue { line });
        };
        let permission = PluginPermission::from_str_name(raw)
            .ok_or(PluginError::ManifestInvalidValue { line })?;
        let bit = validate::permission_bit(permission);
        if (seen_mask & bit) != 0 {
            return Err(PluginError::ManifestInvalidValue { line });
        }
        seen_mask |= bit;
        parsed.push(permission);
    }
    Ok(parsed)
}

/// Parses a `requires` multi-argument `BareWord` field enforcing bounds, valid plugin IDs, and uniqueness.
fn parse_requires_field(field: &FieldNode) -> Result<Vec<String>, PluginError> {
    let line = field.location().line;
    if field.arguments.is_empty() {
        return Err(PluginError::ManifestInvalidValue { line });
    }
    if field.arguments.len() > MAX_MANIFEST_DEPENDENCIES {
        return Err(PluginError::ManifestLimitExceeded {
            limit: MAX_MANIFEST_DEPENDENCIES,
        });
    }
    let mut parsed = Vec::with_capacity(field.arguments.len());
    let mut seen = HashSet::with_capacity(field.arguments.len());
    for token in &field.arguments {
        let ArgumentToken::BareWord(raw) = token else {
            return Err(PluginError::ManifestInvalidValue { line });
        };
        if !validate::is_valid_plugin_identifier(raw) {
            return Err(PluginError::InvalidIdentifier);
        }
        if !seen.insert(raw.as_str()) {
            return Err(PluginError::ManifestInvalidValue { line });
        }
        parsed.push(raw.clone());
    }
    Ok(parsed)
}

/// Pushes one parsed repeatable Top-Level Block onto `items` after enforcing `limit`.
fn push_bounded_block<T, F>(items: &mut Vec<T>, limit: usize, parse: F) -> Result<(), PluginError>
where
    F: FnOnce() -> Result<T, PluginError>,
{
    if items.len() >= limit {
        return Err(PluginError::ManifestLimitExceeded { limit });
    }
    items.push(parse()?);
    Ok(())
}

/// Sets one parsed singleton Top-Level Block slot or rejects duplicates.
fn set_singleton_block<T, F>(
    slot: &mut Option<T>,
    directive: &'static str,
    line: usize,
    parse: F,
) -> Result<(), PluginError>
where
    F: FnOnce() -> Result<T, PluginError>,
{
    if slot.is_some() {
        return Err(PluginError::ManifestDuplicateBlock {
            directive: directive.to_owned(),
            line,
        });
    }
    *slot = Some(parse()?);
    Ok(())
}

#[cfg(test)]
mod tests {
    use crate::manifest::paths::{normalize_plugin_relative_path, validate_manifest_runtime_path};
    use crate::manifest::types::{
        FileHandlerMode, SettingsSectionBucket, SlotPlacement, UiRegion, WasmDependencyMode,
        WindowMode, DEFAULT_HANDLER_PRIORITY,
    };
    use crate::sync_contract::{
        ConflictResolutionPolicy, ExternalChangePolicy, MemoryAuthority, SyncHookKind, SyncStrategy,
    };

    use super::*;

    const FULL_MANIFEST_WITH_WASM: &str = r#"NOM 1.0.0

plugin 7pDfV1eW2x 2026-12-06T00:00:00Z {
    plugin_spec 0.5.0
    id pdf
    name "PDF viewer"
    version 0.1.0
    description "Displays PDF files and inspects metadata."
    origin core
    permissions settings:read settings:write file:read sync:rules wasm:execute

    file_handler fh-pdf 2026-12-06T00:00:00Z {
        extensions ".pdf"
        mime_types "application/pdf"
        priority 100
        mode view
    }

    ui ui-main 2026-12-06T00:00:00Z {
        entry "ui/pdf-viewer.js"
        tag_name stratomicon-pdf-viewer
        styles "ui/pdf-viewer.css"
    }

    wasm wasm-main 2026-12-06T00:00:00Z {
        path "pdf_inspector.wasm"
        mode optional
        commands inspect_pdf
        hooks on_file_read
    }

    sync sync-main 2026-12-06T00:00:00Z {
        strategy binary_atomic
        on_conflict keep_both
        watch_external_changes reload
        memory_authority disk_first
    }
}
"#;

    const EXTERNAL_RULESET_AND_CONFIG_MANIFEST: &str = r#"NOM 1.0.0

plugin 9bRdVw3kLm 2026-12-06T00:00:00Z {
    plugin_spec 0.5.0
    id board-view
    name "Board view"
    version 0.2.0
    origin external
    permissions settings:read settings:write

    ui ui-main 2026-12-06T00:00:00Z {
        entry "ui/board-view.js"
        styles "ui/board-view.css"
    }

    ui_slot slot-window 2026-12-06T00:00:00Z {
        id board-main
        region window
        title "Board view"
        icon columns
        window_mode multi
        min_width 320
        min_height 220
        default true
        order 10
    }

    ruleset_file rs-board 2026-12-06T00:00:00Z {
        path "rulesets/board.nom"
    }

    config_section cfg-ui 2026-12-06T00:00:00Z {
        section ui
        storage_bucket device
        description "Device-local board drawer state."
    }
}
"#;

    #[test]
    fn parser_reads_full_strat_plugin_0_5_0_manifest_with_wasm_and_sync() {
        let manifest =
            parse_plugin_manifest(FULL_MANIFEST_WITH_WASM).expect("valid manifest must parse");
        assert_eq!(manifest.entity_id, "7pDfV1eW2x");
        assert_eq!(manifest.plugin_spec, "0.5.0");
        assert_eq!(manifest.id, "pdf");
        assert_eq!(manifest.name, "PDF viewer");
        assert_eq!(manifest.version, "0.1.0");
        assert_eq!(manifest.origin, PluginOrigin::Core);
        assert_eq!(manifest.permissions.len(), 5);
        assert!(manifest.has_permission(PluginPermission::WasmExecute));
        assert_eq!(manifest.file_handlers.len(), 1);
        assert_eq!(manifest.file_handlers[0].extensions, vec![".pdf"]);
        assert_eq!(
            manifest.file_handlers[0].mime_types,
            vec!["application/pdf"]
        );
        assert_eq!(manifest.file_handlers[0].priority, 100);
        assert_eq!(manifest.file_handlers[0].mode, FileHandlerMode::View);

        let ui = manifest.ui.expect("ui block must be present");
        assert_eq!(ui.entry, "ui/pdf-viewer.js");
        assert_eq!(ui.tag_name.as_deref(), Some("stratomicon-pdf-viewer"));
        assert_eq!(ui.styles.as_deref(), Some("ui/pdf-viewer.css"));

        let wasm = manifest.wasm.expect("wasm block must be present");
        assert_eq!(wasm.path, "pdf_inspector.wasm");
        assert_eq!(wasm.mode, WasmDependencyMode::Optional);
        assert_eq!(wasm.commands, vec!["inspect_pdf"]);
        assert_eq!(wasm.hooks, vec![SyncHookKind::OnFileRead]);

        let sync = manifest.sync.expect("sync block must be present");
        assert_eq!(sync.strategy, SyncStrategy::BinaryAtomic);
        assert_eq!(sync.on_conflict, ConflictResolutionPolicy::KeepBoth);
        assert_eq!(sync.watch_external_changes, ExternalChangePolicy::Reload);
        assert_eq!(sync.memory_authority, MemoryAuthority::DiskFirst);
    }

    #[test]
    fn parser_reads_tile_window_ruleset_file_and_config_section_blocks() {
        let manifest = parse_plugin_manifest(EXTERNAL_RULESET_AND_CONFIG_MANIFEST)
            .expect("external ruleset/config manifest must parse");
        assert_eq!(manifest.id, "board-view");
        assert_eq!(manifest.origin, PluginOrigin::External);
        assert_eq!(manifest.ui_slots.len(), 1);
        assert_eq!(manifest.ui_slots[0].id, "board-main");
        assert_eq!(manifest.ui_slots[0].region, UiRegion::Window);
        assert_eq!(manifest.ui_slots[0].window_mode, Some(WindowMode::Multi));
        assert_eq!(manifest.ui_slots[0].placement, Some(SlotPlacement::Top));
        assert_eq!(manifest.ui_slots[0].min_width, Some(320));
        assert_eq!(manifest.ui_slots[0].min_height, Some(220));
        assert_eq!(manifest.rulesets.len(), 1);
        assert_eq!(manifest.rulesets[0].path, "rulesets/board.nom");
        assert_eq!(manifest.config_sections.len(), 1);
        assert_eq!(manifest.config_sections[0].section, "ui");
        assert_eq!(
            manifest.config_sections[0].storage_bucket,
            SettingsSectionBucket::Device
        );
        assert!(!manifest.config_sections[0].auto_form);
        assert_eq!(manifest.config_sections[0].settings_title, None);
        assert_eq!(manifest.config_sections[0].settings_order, None);

        let default_bucket_manifest = parse_plugin_manifest(
            "NOM 1.0.0\n\nplugin 9bRdVw3kLn 2026-12-06T00:00:00Z {\n\
                plugin_spec 0.5.0\n\
                id default-bucket\n\
                name \"Default bucket\"\n\
                version 0.1.0\n\
                origin external\n\
                config_section cfg-ui 2026-12-06T00:00:00Z {\n\
                    section ui\n\
                }\n\
            }\n",
        )
        .expect("config_section omitting storage_bucket must default to device");
        assert_eq!(
            default_bucket_manifest.config_sections[0].storage_bucket,
            SettingsSectionBucket::Device
        );

        assert_eq!(
            SettingsSectionBucket::default(),
            SettingsSectionBucket::Device
        );
        assert_eq!(SettingsSectionBucket::Device.as_str(), "device");
        assert_eq!(SettingsSectionBucket::VaultLocal.as_str(), "vault_local");
        assert_eq!(SettingsSectionBucket::VaultShared.as_str(), "vault_shared");
        assert_eq!(
            SettingsSectionBucket::from_str_name("device"),
            Some(SettingsSectionBucket::Device)
        );
        assert_eq!(
            SettingsSectionBucket::from_str_name("vault_local"),
            Some(SettingsSectionBucket::VaultLocal)
        );
        assert_eq!(
            SettingsSectionBucket::from_str_name("vault_shared"),
            Some(SettingsSectionBucket::VaultShared)
        );
        assert_eq!(SettingsSectionBucket::from_str_name("portable"), None);

        let legacy_tier_policy = EXTERNAL_RULESET_AND_CONFIG_MANIFEST
            .replace("storage_bucket device", "tier_policy device_only");
        assert!(matches!(
            parse_plugin_manifest(&legacy_tier_policy),
            Err(PluginError::ManifestUnexpectedDirective { directive, .. })
                if directive == "tier_policy"
        ));

        let invalid_bucket = EXTERNAL_RULESET_AND_CONFIG_MANIFEST
            .replace("storage_bucket device", "storage_bucket portable");
        assert!(matches!(
            parse_plugin_manifest(&invalid_bucket),
            Err(PluginError::ManifestInvalidValue { .. })
        ));
    }

    #[test]
    fn parser_reads_and_validates_config_section_auto_form_fields() {
        let valid = "NOM 1.0.0\n\nplugin 1a2b3c4d5e 2026-12-30T00:00:00Z {\n\
            plugin_spec 0.5.0\n\
            id auto-cfg\n\
            name \"Auto Config\"\n\
            version 0.1.0\n\
            origin external\n\
            permissions settings:read settings:write\n\
            ruleset_file rs1 2026-12-30T00:00:00Z {\n\
                path \"rulesets/config.nom\"\n\
            }\n\
            config_section cs1 2026-12-30T00:00:00Z {\n\
                section config\n\
                storage_bucket vault_local\n\
                description \"Auto-rendered settings.\"\n\
                auto_form true\n\
                settings_title \"Auto Config\"\n\
                settings_order 35\n\
            }\n\
        }\n";
        let manifest = parse_plugin_manifest(valid).expect("auto_form config_section must parse");
        assert_eq!(manifest.config_sections.len(), 1);
        assert_eq!(
            manifest.config_sections[0].storage_bucket,
            SettingsSectionBucket::VaultLocal
        );
        assert!(manifest.config_sections[0].auto_form);
        assert_eq!(
            manifest.config_sections[0].settings_title.as_deref(),
            Some("Auto Config")
        );
        assert_eq!(manifest.config_sections[0].settings_order, Some(35));

        let missing_write = valid.replace(
            "permissions settings:read settings:write",
            "permissions settings:read",
        );
        assert!(matches!(
            parse_plugin_manifest(&missing_write),
            Err(PluginError::ManifestInvalidValue { .. })
        ));

        let missing_read = valid.replace(
            "permissions settings:read settings:write",
            "permissions settings:write",
        );
        assert!(matches!(
            parse_plugin_manifest(&missing_read),
            Err(PluginError::ManifestInvalidValue { .. })
        ));

        let missing_ruleset = "NOM 1.0.0\n\nplugin 1a2b3c4d5e 2026-12-30T00:00:00Z {\n\
            plugin_spec 0.5.0\n\
            id auto-cfg\n\
            name \"Auto Config\"\n\
            version 0.1.0\n\
            origin external\n\
            permissions settings:read settings:write\n\
            config_section cs1 2026-12-30T00:00:00Z {\n\
                section config\n\
                auto_form true\n\
            }\n\
        }\n";
        assert!(matches!(
            parse_plugin_manifest(missing_ruleset),
            Err(PluginError::ManifestInvalidValue { .. })
        ));
    }

    #[test]
    fn parser_rejects_legacy_0_3_0_spec_and_invalid_tile_slot_combinations() {
        assert!(matches!(
            parse_plugin_manifest(
                "NOM 1.0.0\n\nplugin 1a2b3c4d5e 2026-12-06T00:00:00Z {\n    plugin_spec 0.3.0\n    id legacy\n    name \"Legacy\"\n    version 0.1.0\n    origin external\n}\n"
            ),
            Err(PluginError::UnsupportedPluginSpec { .. })
        ));
        assert!(matches!(
            parse_plugin_manifest(
                "NOM 1.0.0\n\nplugin 1a2b3c4d5e 2026-12-06T00:00:00Z {\n    plugin_spec 0.5.0\n    id bad-slot\n    name \"Bad\"\n    version 0.1.0\n    origin external\n    ui_slot s1 2026-12-06T00:00:00Z {\n        id opts\n        region settings\n        title \"Opts\"\n        window_mode single\n    }\n}\n"
            ),
            Err(PluginError::ManifestInvalidValue { .. })
        ));
        assert!(matches!(
            parse_plugin_manifest(
                "NOM 1.0.0\n\nplugin 1a2b3c4d5e 2026-12-06T00:00:00Z {\n    plugin_spec 0.5.0\n    id bad-slot\n    name \"Bad\"\n    version 0.1.0\n    origin external\n    ui_slot s1 2026-12-06T00:00:00Z {\n        id pill\n        region top_bar\n        title \"Pill\"\n        placement bottom\n    }\n}\n"
            ),
            Err(PluginError::ManifestInvalidValue { .. })
        ));
        assert!(matches!(
            parse_plugin_manifest(
                "NOM 1.0.0\n\nplugin 1a2b3c4d5e 2026-12-06T00:00:00Z {\n    plugin_spec 0.5.0\n    id bad-slot\n    name \"Bad\"\n    version 0.1.0\n    origin external\n    ui_slot s1 2026-12-06T00:00:00Z {\n        id win\n        region window\n        title \"Win\"\n        min_width 120\n    }\n}\n"
            ),
            Err(PluginError::ManifestInvalidValue { .. })
        ));
    }

    #[test]
    fn parser_rejects_legacy_syntax_wrong_spec_bad_ids_traversal_and_duplicates() {
        assert!(matches!(
            parse_plugin_manifest(
                "plugin \"legacy\" {\n    name \"Old\"\n    version \"0.1.0\"\n}\n"
            ),
            Err(PluginError::ManifestNomBase(_))
        ));

        assert!(matches!(
            parse_plugin_manifest(
                "NOM 1.0.0\n\nconfig 1a2b3c4d5e 2026-12-06T00:00:00Z {\n    plugin_spec 0.5.0\n}\n"
            ),
            Err(PluginError::ManifestInvalidEntity { .. })
        ));

        assert!(matches!(
            parse_plugin_manifest(
                "NOM 1.0.0\n\nplugin 1a2b3c4d5e 2026-12-06T00:00:00Z {\n    plugin_spec 0.2.0\n    id bad\n    name \"Bad\"\n    version 0.1.0\n    origin external\n}\n"
            ),
            Err(PluginError::UnsupportedPluginSpec { .. })
        ));

        for bad_id in ["core", "my_plugin", "0leading", "Upper"] {
            let source = format!(
                "NOM 1.0.0\n\nplugin 1a2b3c4d5e 2026-12-06T00:00:00Z {{\n    plugin_spec 0.5.0\n    id {bad_id}\n    name \"Bad\"\n    version 0.1.0\n    origin external\n}}\n"
            );
            assert!(
                matches!(
                    parse_plugin_manifest(&source),
                    Err(PluginError::InvalidIdentifier)
                ),
                "expected InvalidIdentifier for `{bad_id}`"
            );
        }

        assert!(matches!(
            parse_plugin_manifest(
                "NOM 1.0.0\n\nplugin 1a2b3c4d5e 2026-12-06T00:00:00Z {\n    plugin_spec 0.5.0\n    id bad-path\n    name \"Bad\"\n    version 0.1.0\n    origin external\n    ui ui-main 2026-12-06T00:00:00Z {\n        entry \"./ui/view.js\"\n    }\n}\n"
            ),
            Err(PluginError::InvalidRelativePath)
        ));

        assert!(matches!(
            parse_plugin_manifest(
                "NOM 1.0.0\n\nplugin 1a2b3c4d5e 2026-12-06T00:00:00Z {\n    plugin_spec 0.5.0\n    id dev-path\n    name \"Bad\"\n    version 0.1.0\n    origin external\n    wasm wasm-main 2026-12-06T00:00:00Z {\n        path \"wasm/module.wasm\"\n        mode optional\n    }\n}\n"
            ),
            Err(PluginError::InvalidRelativePath)
        ));

        assert!(matches!(
            parse_plugin_manifest(
                "NOM 1.0.0\n\nplugin 1a2b3c4d5e 2026-12-06T00:00:00Z {\n    plugin_spec 0.5.0\n    id bad-nom-ext\n    name \"Bad\"\n    version 0.1.0\n    origin external\n    file_handler fh-1 2026-12-06T00:00:00Z {\n        extensions \".nom\"\n    }\n}\n"
            ),
            Err(PluginError::ManifestInvalidValue { .. })
        ));

        assert!(matches!(
            parse_plugin_manifest(
                "NOM 1.0.0\n\nplugin 1a2b3c4d5e 2026-12-06T00:00:00Z {\n    plugin_spec 0.5.0\n    id deep\n    name \"Deep\"\n    version 0.1.0\n    origin external\n    ui ui-main 2026-12-06T00:00:00Z {\n        entry \"ui/a.js\"\n        nested sub-1 {\n            key \"val\"\n        }\n    }\n}\n"
            ),
            Err(PluginError::ManifestMaxDepthExceeded { max_depth: 2 })
        ));

        assert!(matches!(
            parse_plugin_manifest(
                "NOM 1.0.0\n\nplugin 1a2b3c4d5e 2026-12-06T00:00:00Z {\n    plugin_spec 0.5.0\n    id dup-ui\n    name \"Dup\"\n    version 0.1.0\n    origin external\n    ui ui-1 2026-12-06T00:00:00Z {\n        entry \"ui/a.js\"\n    }\n    ui ui-2 2026-12-06T00:00:00Z {\n        entry \"ui/b.js\"\n    }\n}\n"
            ),
            Err(PluginError::ManifestDuplicateBlock { .. })
        ));

        assert!(matches!(
            parse_plugin_manifest(
                "NOM 1.0.0\n\nplugin 1a2b3c4d5e 2026-12-06T00:00:00Z {\n    plugin_spec 0.5.0\n    id bad-rs\n    name \"Bad RS\"\n    version 0.1.0\n    origin external\n    ruleset_file rs-1 2026-12-06T00:00:00Z {\n        path \"plugin.nom\"\n    }\n}\n"
            ),
            Err(PluginError::InvalidRelativePath)
        ));
    }

    #[test]
    fn parser_validates_entity_block_handlers_and_core_only_vault_seeds() {
        let core_source = r#"NOM 1.0.0

plugin 4bAsE1mN9p 2026-12-06T00:00:00Z {
    plugin_spec 0.5.0
    id app-base
    name "Workspace"
    version 0.1.0
    origin core
    required true

    ui ui-main 2026-12-06T00:00:00Z {
        entry "ui/app-base.js"
    }

    entity_handler eh-doc 2026-12-06T00:00:00Z {
        directive document
        tag_name stratomicon-document-view
        priority 120
    }

    block_handler bh-text 2026-12-06T00:00:00Z {
        directive text
        applies_to document template
        tag_name stratomicon-text-block
    }

    vault_seed seed-welcome 2026-12-06T00:00:00Z {
        source "assets/starter/Welcome to Stratomicon.nom"
        target "Welcome to Stratomicon.nom"
    }
}
"#;
        let parsed =
            parse_plugin_manifest(core_source).expect("valid 0.3.0 core manifest must parse");
        assert_eq!(parsed.entity_handlers.len(), 1);
        assert_eq!(parsed.entity_handlers[0].directive, "document");
        assert_eq!(parsed.entity_handlers[0].priority, 120);
        assert_eq!(parsed.block_handlers.len(), 1);
        assert_eq!(parsed.block_handlers[0].directive, "text");
        assert_eq!(
            parsed.block_handlers[0].applies_to,
            vec!["document", "template"]
        );
        assert_eq!(parsed.block_handlers[0].priority, DEFAULT_HANDLER_PRIORITY);
        assert_eq!(parsed.vault_seeds.len(), 1);
        assert_eq!(parsed.vault_seeds[0].target, "Welcome to Stratomicon.nom");

        let external_ok = r#"NOM 1.0.0

plugin 9aCmEbRd01 2026-12-06T00:00:00Z {
    plugin_spec 0.5.0
    id acme-board
    name "Acme board"
    version 0.1.0
    origin external

    ui ui-main 2026-12-06T00:00:00Z {
        entry "ui/board.js"
    }

    entity_handler eh-board 2026-12-06T00:00:00Z {
        directive acme-board::board
        tag_name acme-board-view
    }

    block_handler bh-card 2026-12-06T00:00:00Z {
        directive acme-board::card
        tag_name acme-card-block
    }
}
"#;
        let parsed_external =
            parse_plugin_manifest(external_ok).expect("prefixed external handlers must parse");
        assert_eq!(parsed_external.block_handlers[0].applies_to, vec!["*"]);
    }

    #[test]
    fn parser_rejects_invalid_handler_namespaces_missing_ui_external_seeds_and_mixed_applies_to() {
        assert!(matches!(
            parse_plugin_manifest(
                r#"NOM 1.0.0

plugin 9aCmEbRd02 2026-12-06T00:00:00Z {
    plugin_spec 0.5.0
    id acme-board
    name "Acme board"
    version 0.1.0
    origin external

    ui ui-main 2026-12-06T00:00:00Z {
        entry "ui/board.js"
    }

    entity_handler eh-hijack 2026-12-06T00:00:00Z {
        directive document
        tag_name acme-hijack-view
    }
}
"#
            ),
            Err(PluginError::InvalidDirectiveNamespace)
        ));

        assert!(matches!(
            parse_plugin_manifest(
                r#"NOM 1.0.0

plugin 9aCmEbRd03 2026-12-06T00:00:00Z {
    plugin_spec 0.5.0
    id acme-board
    name "Acme board"
    version 0.1.0
    origin external

    block_handler bh-noui 2026-12-06T00:00:00Z {
        directive acme-board::card
        tag_name acme-card-block
    }
}
"#
            ),
            Err(PluginError::ManifestMissingField { field: "ui" })
        ));

        assert!(matches!(
            parse_plugin_manifest(
                r#"NOM 1.0.0

plugin 9aCmEbRd04 2026-12-06T00:00:00Z {
    plugin_spec 0.5.0
    id acme-board
    name "Acme board"
    version 0.1.0
    origin external

    vault_seed seed-bad 2026-12-06T00:00:00Z {
        source "assets/starter/Note.nom"
        target "Note.nom"
    }
}
"#
            ),
            Err(PluginError::OriginMismatch)
        ));

        assert!(matches!(
            parse_plugin_manifest(
                r#"NOM 1.0.0

plugin 9aCmEbRd05 2026-12-06T00:00:00Z {
    plugin_spec 0.5.0
    id app-base
    name "Workspace"
    version 0.1.0
    origin core

    ui ui-main 2026-12-06T00:00:00Z {
        entry "ui/app-base.js"
    }

    block_handler bh-mix 2026-12-06T00:00:00Z {
        directive text
        applies_to * document
        tag_name stratomicon-text-block
    }
}
"#
            ),
            Err(PluginError::ManifestInvalidValue { .. })
        ));
    }

    #[test]
    fn relative_path_normalizer_rejects_traversal_hidden_dot_slash_and_dev_dirs() {
        assert_eq!(
            normalize_plugin_relative_path("ui/pdf-viewer.js").expect("valid path"),
            "ui/pdf-viewer.js"
        );
        assert_eq!(
            validate_manifest_runtime_path("rulesets/board.nom").expect("valid ruleset path"),
            "rulesets/board.nom"
        );

        for invalid in [
            "",
            " ui/a.js",
            "./ui/a.js",
            "/etc/passwd",
            "../secret.js",
            "ui/../secret.js",
            "ui/.hidden.js",
            ".env",
            "ui\\windows.js",
            "C:drive.js",
            "ui/bad\0.js",
            "ui//double.js",
            "ui/",
        ] {
            assert!(
                matches!(
                    normalize_plugin_relative_path(invalid),
                    Err(PluginError::InvalidRelativePath)
                ),
                "expected rejection for `{invalid}`"
            );
        }

        for excluded in [
            "wasm/mod.wasm",
            "target/out.js",
            "node_modules/pkg/index.js",
            "tests/fixture.nom",
        ] {
            assert!(
                matches!(
                    validate_manifest_runtime_path(excluded),
                    Err(PluginError::InvalidRelativePath)
                ),
                "expected excluded dev dir rejection for `{excluded}`"
            );
        }
    }

    #[test]
    fn parser_rejects_reserved_handler_directives_with_real_source_line_numbers() {
        let entity_reserved = "NOM 1.0.0\n\nplugin 9rEsErVe01 2026-12-06T00:00:00Z {\n    plugin_spec 0.5.0\n    id app-res\n    name \"Reserved\"\n    version 0.1.0\n    origin core\n    ui ui-main 2026-12-06T00:00:00Z {\n        entry \"ui/a.js\"\n    }\n    entity_handler eh-bad 2026-12-06T00:00:00Z {\n        directive deleted\n        tag_name app-res-view\n    }\n}\n";
        assert!(
            matches!(
                parse_plugin_manifest(entity_reserved),
                Err(PluginError::ManifestInvalidValue { line: 13 })
            ),
            "reserved entity_handler.directive must report source line 13"
        );

        let block_reserved = "NOM 1.0.0\n\nplugin 9rEsErVe02 2026-12-06T00:00:00Z {\n    plugin_spec 0.5.0\n    id app-res\n    name \"Reserved\"\n    version 0.1.0\n    origin core\n    ui ui-main 2026-12-06T00:00:00Z {\n        entry \"ui/a.js\"\n    }\n    block_handler bh-bad 2026-12-06T00:00:00Z {\n        directive ruleset\n        tag_name app-res-block\n    }\n}\n";
        assert!(
            matches!(
                parse_plugin_manifest(block_reserved),
                Err(PluginError::ManifestInvalidValue { line: 13 })
            ),
            "reserved block_handler.directive must report source line 13"
        );

        let applies_to_reserved = "NOM 1.0.0\n\nplugin 9rEsErVe03 2026-12-06T00:00:00Z {\n    plugin_spec 0.5.0\n    id app-res\n    name \"Reserved\"\n    version 0.1.0\n    origin core\n    ui ui-main 2026-12-06T00:00:00Z {\n        entry \"ui/a.js\"\n    }\n    block_handler bh-bad 2026-12-06T00:00:00Z {\n        directive custom\n        applies_to deleted\n        tag_name app-res-block\n    }\n}\n";
        assert!(
            matches!(
                parse_plugin_manifest(applies_to_reserved),
                Err(PluginError::ManifestInvalidValue { line: 14 })
            ),
            "reserved block_handler.applies_to must report source line 14"
        );
    }

    #[test]
    fn parser_validates_requires_window_slot_and_optional_core_handler_prefix_parity() {
        let valid = parse_plugin_manifest(
            r#"NOM 1.0.0

plugin 6gAlTeSt01 2026-12-27T00:00:00Z {
    plugin_spec 0.5.0
    id app-viewer
    name "Viewer"
    version 0.1.0
    origin core
    requires dep-a dep-b

    ui ui-main 2026-12-27T00:00:00Z {
        entry "ui/viewer.js"
    }

    ui_slot slot-viewer 2026-12-27T00:00:00Z {
        id viewer
        region window
        title "Viewer"
        window_mode multi
        placement none
    }

    file_handler fh-img 2026-12-27T00:00:00Z {
        extensions ".png"
        window_slot viewer
    }

    block_handler bh-img 2026-12-27T00:00:00Z {
        directive app-viewer::block
        applies_to *
        tag_name app-viewer-block
    }
}
"#,
        )
        .expect("optional Core plugin with requires, window_slot, and prefixed block_handler must parse");
        assert_eq!(valid.requires, vec!["dep-a", "dep-b"]);
        assert_eq!(
            valid.file_handlers[0].window_slot.as_deref(),
            Some("viewer")
        );
        assert_eq!(valid.block_handlers[0].directive, "app-viewer::block");

        // Optional Core (required false) must enforce <plugin_id>::<noun> just like External plugins.
        let unprefixed_optional_core = r#"NOM 1.0.0

plugin 6gAlTeSt02 2026-12-27T00:00:00Z {
    plugin_spec 0.5.0
    id app-tables
    name "Tables"
    version 0.1.0
    origin core

    ui ui-main 2026-12-27T00:00:00Z {
        entry "ui/tables.js"
    }

    block_handler bh-table 2026-12-27T00:00:00Z {
        directive table
        applies_to *
        tag_name app-tables-block
    }
}
"#;
        assert!(
            matches!(
                parse_plugin_manifest(unprefixed_optional_core),
                Err(PluginError::InvalidDirectiveNamespace)
            ),
            "optional Core plugin declaring unprefixed block_handler directive must fail with InvalidDirectiveNamespace"
        );

        let underscore_optional_core =
            unprefixed_optional_core.replace("directive table", "directive app-tables_table");
        assert!(
            matches!(
                parse_plugin_manifest(&underscore_optional_core),
                Err(PluginError::InvalidDirectiveNamespace)
            ),
            "optional Core plugin declaring legacy underscore prefix must fail with InvalidDirectiveNamespace"
        );

        // Self-dependency, duplicate dependency, invalid/core dependency, and required+requires must fail.
        for (label, requires_line, extra_line) in [
            ("self-dep", "requires app-self", ""),
            ("duplicate", "requires dep-a dep-a", ""),
            ("empty", "requires", ""),
            ("quoted", "requires \"dep-a\"", ""),
            ("required-with-requires", "requires dep-a", "required true"),
        ] {
            let source = format!(
                "NOM 1.0.0\n\nplugin 6gAlTeSt03 2026-12-27T00:00:00Z {{\n    plugin_spec 0.5.0\n    id app-self\n    name \"Self\"\n    version 0.1.0\n    origin core\n    {extra_line}\n    {requires_line}\n}}\n"
            );
            assert!(
                matches!(
                    parse_plugin_manifest(&source),
                    Err(PluginError::ManifestInvalidValue { .. } | PluginError::ManifestNomBase(_))
                ),
                "{label} must be rejected"
            );
        }

        let core_dep = "NOM 1.0.0\n\nplugin 6gAlTeSt04 2026-12-27T00:00:00Z {\n    plugin_spec 0.5.0\n    id app-bad\n    name \"Bad\"\n    version 0.1.0\n    origin core\n    requires core\n}\n";
        assert!(matches!(
            parse_plugin_manifest(core_dep),
            Err(PluginError::InvalidIdentifier)
        ));

        let too_many_deps: String = (0..=MAX_MANIFEST_DEPENDENCIES)
            .map(|index| format!("dep-{index}"))
            .collect::<Vec<_>>()
            .join(" ");
        let over_limit = format!(
            "NOM 1.0.0\n\nplugin 6gAlTeSt05 2026-12-27T00:00:00Z {{\n    plugin_spec 0.5.0\n    id app-many\n    name \"Many\"\n    version 0.1.0\n    origin core\n    requires {too_many_deps}\n}}\n"
        );
        assert!(matches!(
            parse_plugin_manifest(&over_limit),
            Err(PluginError::ManifestLimitExceeded {
                limit: MAX_MANIFEST_DEPENDENCIES
            })
        ));

        // window_slot targeting a non-existent or non-window slot must fail.
        let missing_slot = r#"NOM 1.0.0

plugin 6gAlTeSt06 2026-12-27T00:00:00Z {
    plugin_spec 0.5.0
    id app-bad-slot
    name "Bad slot"
    version 0.1.0
    origin core

    ui ui-main 2026-12-27T00:00:00Z {
        entry "ui/main.js"
    }

    ui_slot slot-settings 2026-12-27T00:00:00Z {
        id viewer
        region settings
        title "Settings"
    }

    file_handler fh-img 2026-12-27T00:00:00Z {
        extensions ".png"
        window_slot viewer
    }
}
"#;
        assert!(matches!(
            parse_plugin_manifest(missing_slot),
            Err(PluginError::ManifestInvalidValue { .. })
        ));
    }

    #[test]
    fn parser_validates_link_handler_blocks_targets_and_window_slot() {
        let valid = parse_plugin_manifest(
            r#"NOM 1.0.0

plugin 6lNkTeSt01 2026-12-27T00:00:00Z {
    plugin_spec 0.5.0
    id web-preview
    name "Web preview"
    version 0.1.0
    origin external

    ui ui-main 2026-12-27T00:00:00Z {
        entry "ui/preview.js"
    }

    ui_slot slot-viewer 2026-12-27T00:00:00Z {
        id viewer
        region window
        title "Web preview"
        window_mode multi
        placement none
    }

    link_handler lh-main 2026-12-27T00:00:00Z {
        targets url local_path
        window_slot viewer
        priority 150
    }
}
"#,
        )
        .expect("valid link_handler manifest must parse");
        assert_eq!(valid.link_handlers.len(), 1);
        assert_eq!(
            valid.link_handlers[0].targets,
            vec![
                crate::manifest::types::LinkTargetKind::Url,
                crate::manifest::types::LinkTargetKind::LocalPath,
            ]
        );
        assert_eq!(valid.link_handlers[0].window_slot, "viewer");
        assert_eq!(valid.link_handlers[0].priority, 150);

        // Missing window_slot, unknown target, duplicate target, or non-window slot must fail.
        for bad_block in [
            "targets url",
            "window_slot viewer",
            "targets ftp\n        window_slot viewer",
            "targets url url\n        window_slot viewer",
            "targets url\n        window_slot missing",
        ] {
            let source = format!(
                "NOM 1.0.0\n\nplugin 6lNkTeSt02 2026-12-27T00:00:00Z {{\n    plugin_spec 0.5.0\n    id web-bad\n    name \"Web bad\"\n    version 0.1.0\n    origin external\n    ui ui-main 2026-12-27T00:00:00Z {{\n        entry \"ui/preview.js\"\n    }}\n    ui_slot slot-viewer 2026-12-27T00:00:00Z {{\n        id viewer\n        region window\n        title \"Viewer\"\n    }}\n    link_handler lh-bad 2026-12-27T00:00:00Z {{\n        {bad_block}\n    }}\n}}\n"
            );
            assert!(
                parse_plugin_manifest(&source).is_err(),
                "invalid link_handler must fail: {bad_block}"
            );
        }
    }

    #[test]
    fn manifest_parser_rejects_entity_and_block_header_attributes() {
        let entity_attr = concat!(
            "NOM 1.0.0\n\n",
            "plugin 6lNkTeSt03 2026-12-27T00:00:00Z fixed=all {\n",
            "    plugin_spec 0.5.0\n",
            "    id attr-bad\n",
            "    name \"Attr bad\"\n",
            "    version 0.1.0\n",
            "    origin external\n",
            "}\n",
        );
        assert!(matches!(
            parse_plugin_manifest(entity_attr),
            Err(PluginError::ManifestInvalidValue { line: 3 })
        ));

        let block_attr = concat!(
            "NOM 1.0.0\n\n",
            "plugin 6lNkTeSt04 2026-12-27T00:00:00Z {\n",
            "    plugin_spec 0.5.0\n",
            "    id attr-bad-blk\n",
            "    name \"Attr bad block\"\n",
            "    version 0.1.0\n",
            "    origin external\n",
            "    ui ui-main 2026-12-27T00:00:00Z fixed=top {\n",
            "        entry \"ui/index.js\"\n",
            "    }\n",
            "}\n",
        );
        assert!(matches!(
            parse_plugin_manifest(block_attr),
            Err(PluginError::ManifestInvalidValue { line: 9 })
        ));
    }

    #[test]
    fn parser_rejects_legacy_0_4_0_plugin_spec_on_parse_and_validate() {
        let legacy_040 = concat!(
            "NOM 1.0.0\n\n",
            "plugin 7lEgAcY040 2026-12-30T00:00:00Z {\n",
            "    plugin_spec 0.4.0\n",
            "    id legacy-040\n",
            "    name \"Legacy 0.4.0\"\n",
            "    version 0.1.0\n",
            "    origin external\n",
            "}\n",
        );
        assert!(
            matches!(
                parse_plugin_manifest(legacy_040),
                Err(PluginError::UnsupportedPluginSpec {
                    found: Some(ref observed),
                    line: 4,
                }) if observed == "0.4.0"
            ),
            "plugin_spec 0.4.0 must be rejected with UnsupportedPluginSpec including found value"
        );
        let hint = peek_manifest_identity(legacy_040).expect("identity hint for legacy 0.4.0");
        assert_eq!(hint.id, "legacy-040");
        assert_eq!(hint.version_raw, "0.1.0");
        assert_eq!(hint.origin, Some(PluginOrigin::External));
        assert!(!hint.uses_core_only);

        let masked_core_origin = concat!(
            "NOM 1.0.0\n\n",
            "plugin 7mAsKeD001 2026-12-30T00:00:00Z {\n",
            "    plugin_spec 0.4.0\n",
            "    id masked-core\n",
            "    name \"Masked Core\"\n",
            "    version 0.1.0\n",
            "    origin core\n",
            "    origin external\n",
            "}\n",
        );
        let masked_hint =
            peek_manifest_identity(masked_core_origin).expect("identity hint for masked origin");
        assert!(
            masked_hint.uses_core_only,
            "duplicate origin after origin core must stay latched as uses_core_only"
        );

        assert!(PluginPermission::LogRead.is_core_only());
        assert!(PluginPermission::LogManage.is_core_only());
        assert!(PluginPermission::SyncManage.is_core_only());
        assert!(!PluginPermission::FileRead.is_core_only());

        let legacy_sync_manage = concat!(
            "NOM 1.0.0\n\n",
            "plugin 7sYnCmAn01 2026-12-30T00:00:00Z {\n",
            "    plugin_spec 0.4.0\n",
            "    id legacy-sync-ext\n",
            "    name \"Legacy sync ext\"\n",
            "    version 0.1.0\n",
            "    origin external\n",
            "    permissions file:read sync:manage\n",
            "}\n",
        );
        let sync_hint =
            peek_manifest_identity(legacy_sync_manage).expect("identity hint for sync:manage");
        assert_eq!(sync_hint.id, "legacy-sync-ext");
        assert_eq!(sync_hint.origin, Some(PluginOrigin::External));
        assert!(
            sync_hint.uses_core_only,
            "older-spec external manifest declaring sync:manage must set uses_core_only"
        );

        let mut valid_manifest = parse_plugin_manifest(concat!(
            "NOM 1.0.0\n\n",
            "plugin 7vAlId0500 2026-12-30T00:00:00Z {\n",
            "    plugin_spec 0.5.0\n",
            "    id current-050\n",
            "    name \"Current 0.5.0\"\n",
            "    version 0.1.0\n",
            "    origin external\n",
            "}\n",
        ))
        .expect("plugin_spec 0.5.0 must parse");
        valid_manifest.plugin_spec = "0.4.0".to_owned();
        assert!(
            matches!(
                valid_manifest.validate(),
                Err(PluginError::UnsupportedPluginSpec { .. })
            ),
            "direct validate() must reject plugin_spec 0.4.0"
        );
    }

    #[test]
    fn ui_slot_per_slot_entry_and_styles_validate_without_top_level_ui() {
        let slot_only_manifest = r#"NOM 1.0.0

plugin 7sLoTeNt01 2026-12-30T00:00:00Z {
    plugin_spec 0.5.0
    id slot-only
    name "Slot only"
    version 0.1.0
    origin external

    ui_slot slot-settings 2026-12-30T00:00:00Z {
        id settings
        region settings
        title "Settings"
        entry "ui/settings.js"
        styles "ui/settings.css"
    }

    ui_slot slot-viewer 2026-12-30T00:00:00Z {
        id viewer
        region window
        title "Viewer"
        entry "ui/viewer.mjs"
        styles "ui/viewer.css"
        window_mode multi
        placement none
    }

    file_handler fh-sample 2026-12-30T00:00:00Z {
        extensions ".sample"
        window_slot viewer
    }

    link_handler lh-url 2026-12-30T00:00:00Z {
        targets url
        window_slot viewer
    }
}
"#;
        let parsed = parse_plugin_manifest(slot_only_manifest)
            .expect("ui_slot with per-slot entry and styles must validate with no root ui block");
        assert!(parsed.ui.is_none());
        assert!(parsed.has_ui_script());
        assert_eq!(parsed.ui_slots.len(), 2);
        assert_eq!(parsed.ui_slots[0].entry.as_deref(), Some("ui/settings.js"));
        assert_eq!(
            parsed.ui_slots[0].styles.as_deref(),
            Some("ui/settings.css")
        );
        assert_eq!(parsed.ui_slots[1].entry.as_deref(), Some("ui/viewer.mjs"));
        assert_eq!(parsed.ui_slots[1].styles.as_deref(), Some("ui/viewer.css"));

        // Slot missing both root ui and per-slot entry must fail.
        let missing_entry = r#"NOM 1.0.0

plugin 7sLoTeNt02 2026-12-30T00:00:00Z {
    plugin_spec 0.5.0
    id missing-slot-entry
    name "Missing slot entry"
    version 0.1.0
    origin external

    ui_slot slot-settings 2026-12-30T00:00:00Z {
        id settings
        region settings
        title "Settings"
    }
}
"#;
        assert!(
            matches!(
                parse_plugin_manifest(missing_entry),
                Err(PluginError::ManifestMissingField { field: "entry" })
            ),
            "ui_slot without entry and without top-level ui must fail validation"
        );

        // Second slot omitting entry when first has entry (and no root ui) must also fail.
        let partial_entries = r#"NOM 1.0.0

plugin 7sLoTeNt03 2026-12-30T00:00:00Z {
    plugin_spec 0.5.0
    id partial-slot-entry
    name "Partial slot entry"
    version 0.1.0
    origin external

    ui_slot slot-a 2026-12-30T00:00:00Z {
        id first
        region settings
        title "First"
        entry "ui/first.js"
    }

    ui_slot slot-b 2026-12-30T00:00:00Z {
        id second
        region settings
        title "Second"
    }
}
"#;
        assert!(
            matches!(
                parse_plugin_manifest(partial_entries),
                Err(PluginError::ManifestMissingField { field: "entry" })
            ),
            "every ui_slot must have entry when root ui block is absent"
        );

        // Invalid extensions and traversal/dev-dir paths on ui_slot.entry and ui_slot.styles.
        for (label, entry_value, styles_line) in [
            ("entry .txt extension", "ui/settings.txt", ""),
            ("entry traversal", "../x.js", ""),
            ("entry excluded dev dir", "tests/settings.js", ""),
            (
                "styles .txt extension",
                "ui/settings.js",
                "styles \"ui/settings.txt\"",
            ),
            (
                "styles .js extension",
                "ui/settings.js",
                "styles \"ui/settings.js\"",
            ),
            ("styles traversal", "ui/settings.js", "styles \"../x.css\""),
        ] {
            let source = format!(
                "NOM 1.0.0\n\nplugin 7sLoTeNt04 2026-12-30T00:00:00Z {{\n    plugin_spec 0.5.0\n    id bad-slot-path\n    name \"Bad slot path\"\n    version 0.1.0\n    origin external\n    ui_slot s1 2026-12-30T00:00:00Z {{\n        id settings\n        region settings\n        title \"Settings\"\n        entry \"{entry_value}\"\n        {styles_line}\n    }}\n}}\n"
            );
            assert!(
                matches!(
                    parse_plugin_manifest(&source),
                    Err(PluginError::InvalidRelativePath)
                ),
                "{label} must fail with InvalidRelativePath"
            );
        }

        // Duplicate entry and duplicate styles fields on ui_slot must fail.
        let duplicate_entry = r#"NOM 1.0.0

plugin 7sLoTeNt05 2026-12-30T00:00:00Z {
    plugin_spec 0.5.0
    id dup-entry
    name "Dup entry"
    version 0.1.0
    origin external

    ui_slot s1 2026-12-30T00:00:00Z {
        id settings
        region settings
        title "Settings"
        entry "ui/a.js"
        entry "ui/b.js"
    }
}
"#;
        assert!(
            matches!(
                parse_plugin_manifest(duplicate_entry),
                Err(PluginError::ManifestDuplicateField { field, .. }) if field == "entry"
            ),
            "duplicate ui_slot.entry must fail with ManifestDuplicateField"
        );

        let duplicate_styles = r#"NOM 1.0.0

plugin 7sLoTeNt06 2026-12-30T00:00:00Z {
    plugin_spec 0.5.0
    id dup-styles
    name "Dup styles"
    version 0.1.0
    origin external

    ui_slot s1 2026-12-30T00:00:00Z {
        id settings
        region settings
        title "Settings"
        entry "ui/a.js"
        styles "ui/a.css"
        styles "ui/b.css"
    }
}
"#;
        assert!(
            matches!(
                parse_plugin_manifest(duplicate_styles),
                Err(PluginError::ManifestDuplicateField { field, .. }) if field == "styles"
            ),
            "duplicate ui_slot.styles must fail with ManifestDuplicateField"
        );
    }
}
