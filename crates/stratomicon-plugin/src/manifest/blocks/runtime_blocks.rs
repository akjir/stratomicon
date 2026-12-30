// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Decoders for `wasm`, `sync`, `ruleset_file`, `vault_seed`, and `config_section` Top-Level
//! Blocks inside `plugin.nom`.

use std::collections::HashSet;

use stratomicon_library::{
    is_valid_config_section_suffix, is_valid_lowercase_identifier, ArgumentToken, BlockMember,
    BlockNode, FieldNode,
};

use crate::error::PluginError;
use crate::manifest::blocks::args::{
    self, SEEN_BIT_0, SEEN_BIT_1, SEEN_BIT_2, SEEN_BIT_3, SEEN_BIT_4, SEEN_BIT_5,
};
use crate::manifest::paths;
use crate::manifest::types::{
    ConfigSectionSpec, RulesetDeclSpec, SettingsSectionBucket, VaultSeedSpec, ViewDeclSpec,
    WasmDependencyMode, WasmSpec, MAX_MANIFEST_DESCRIPTION_SCALARS, MAX_MANIFEST_NAME_SCALARS,
    MAX_MANIFEST_WASM_COMMANDS, MAX_MANIFEST_WASM_HOOKS,
};
use crate::manifest::validate;
use crate::sync_contract::{
    ConflictResolutionPolicy, ExternalChangePolicy, MemoryAuthority, SyncHookKind, SyncRuleSpec,
    SyncStrategy,
};

/// Internal accumulator populated while decoding a `config_section` Top-Level Block.
struct ConfigSectionAccumulator {
    auto_form: bool,
    description: Option<String>,
    section: Option<String>,
    settings_order: Option<u32>,
    settings_title: Option<String>,
    storage_bucket: SettingsSectionBucket,
}

impl ConfigSectionAccumulator {
    /// Creates an empty [`ConfigSectionAccumulator`] with canonical defaults.
    const fn new() -> Self {
        Self {
            auto_form: false,
            description: None,
            section: None,
            settings_order: None,
            settings_title: None,
            storage_bucket: SettingsSectionBucket::Device,
        }
    }
}

/// Internal accumulator populated while decoding a `vault_seed` Top-Level Block.
struct VaultSeedAccumulator {
    source: Option<String>,
    target: Option<String>,
}

impl VaultSeedAccumulator {
    /// Creates an empty [`VaultSeedAccumulator`].
    const fn new() -> Self {
        Self {
            source: None,
            target: None,
        }
    }
}

/// Internal accumulator populated while decoding a `wasm` Top-Level Block.
struct WasmAccumulator {
    commands: Vec<String>,
    hooks: Vec<SyncHookKind>,
    mode: Option<WasmDependencyMode>,
    path: Option<String>,
}

impl WasmAccumulator {
    /// Creates an empty [`WasmAccumulator`].
    const fn new() -> Self {
        Self {
            commands: Vec::new(),
            hooks: Vec::new(),
            mode: None,
            path: None,
        }
    }
}

/// Parses a `config_section` Top-Level Block (`STRAT-PLUGIN-005`).
pub(crate) fn parse_config_section_block(
    block: &BlockNode,
) -> Result<ConfigSectionSpec, PluginError> {
    args::ensure_no_sub_blocks(block)?;
    let mut seen_mask: u16 = 0;
    let mut accumulator = ConfigSectionAccumulator::new();

    for member in &block.children {
        let BlockMember::Field(field) = member else {
            continue;
        };
        apply_config_section_field(&mut accumulator, &mut seen_mask, field)?;
    }

    let section = accumulator
        .section
        .ok_or(PluginError::ManifestMissingField { field: "section" })?;
    Ok(ConfigSectionSpec {
        auto_form: accumulator.auto_form,
        description: accumulator.description,
        section,
        settings_order: accumulator.settings_order,
        settings_title: accumulator.settings_title,
        storage_bucket: accumulator.storage_bucket,
    })
}

/// Parses a `ruleset_file` Top-Level Block (`STRAT-PLUGIN-005`).
pub(crate) fn parse_ruleset_file_block(block: &BlockNode) -> Result<RulesetDeclSpec, PluginError> {
    args::ensure_no_sub_blocks(block)?;
    let mut seen_mask: u16 = 0;
    let mut path: Option<String> = None;

    for member in &block.children {
        let BlockMember::Field(field) = member else {
            continue;
        };
        let line = field.location().line;
        if field.name != "path" {
            return Err(PluginError::ManifestUnexpectedDirective {
                directive: field.name.clone(),
                line,
            });
        }
        args::mark_unique_field(&mut seen_mask, SEEN_BIT_0, "path", line)?;
        path = Some(paths::validate_manifest_runtime_path(
            args::single_quoted_argument(field)?,
        )?);
    }

    let resolved_path = path.ok_or(PluginError::ManifestMissingField { field: "path" })?;
    Ok(RulesetDeclSpec {
        path: resolved_path,
    })
}

/// Parses a `sync` Top-Level Block (`STRAT-PLUGIN-005`).
pub(crate) fn parse_sync_block(block: &BlockNode) -> Result<SyncRuleSpec, PluginError> {
    args::ensure_no_sub_blocks(block)?;
    let mut seen_mask: u16 = 0;
    let mut rules = SyncRuleSpec::default_binary();

    for member in &block.children {
        let BlockMember::Field(field) = member else {
            continue;
        };
        apply_sync_field(&mut rules, &mut seen_mask, field)?;
    }
    Ok(rules)
}

/// Parses a `vault_seed` Top-Level Block (`STRAT-PLUGIN-005`, Core-only).
pub(crate) fn parse_vault_seed_block(block: &BlockNode) -> Result<VaultSeedSpec, PluginError> {
    args::ensure_no_sub_blocks(block)?;
    let mut seen_mask: u16 = 0;
    let mut accumulator = VaultSeedAccumulator::new();

    for member in &block.children {
        let BlockMember::Field(field) = member else {
            continue;
        };
        apply_vault_seed_field(&mut accumulator, &mut seen_mask, field)?;
    }

    let source = accumulator
        .source
        .ok_or(PluginError::ManifestMissingField { field: "source" })?;
    let target = accumulator
        .target
        .ok_or(PluginError::ManifestMissingField { field: "target" })?;
    Ok(VaultSeedSpec { source, target })
}

/// Parses a `view_file` Top-Level Block (`STRAT-PLUGIN 0.5.0`).
pub(crate) fn parse_view_file_block(block: &BlockNode) -> Result<ViewDeclSpec, PluginError> {
    args::ensure_no_sub_blocks(block)?;
    let mut seen_mask: u16 = 0;
    let mut path: Option<String> = None;

    for member in &block.children {
        let BlockMember::Field(field) = member else {
            continue;
        };
        let line = field.location().line;
        if field.name != "path" {
            return Err(PluginError::ManifestUnexpectedDirective {
                directive: field.name.clone(),
                line,
            });
        }
        args::mark_unique_field(&mut seen_mask, SEEN_BIT_0, "path", line)?;
        path = Some(paths::validate_manifest_runtime_path(
            args::single_quoted_argument(field)?,
        )?);
    }

    let resolved_path = path.ok_or(PluginError::ManifestMissingField { field: "path" })?;
    Ok(ViewDeclSpec {
        path: resolved_path,
    })
}

/// Parses a `wasm` Top-Level Block (`STRAT-PLUGIN-005`).
pub(crate) fn parse_wasm_block(block: &BlockNode) -> Result<WasmSpec, PluginError> {
    args::ensure_no_sub_blocks(block)?;
    let mut seen_mask: u16 = 0;
    let mut accumulator = WasmAccumulator::new();

    for member in &block.children {
        let BlockMember::Field(field) = member else {
            continue;
        };
        apply_wasm_field(&mut accumulator, &mut seen_mask, field)?;
    }

    let path = accumulator
        .path
        .ok_or(PluginError::ManifestMissingField { field: "path" })?;
    let mode = accumulator
        .mode
        .ok_or(PluginError::ManifestMissingField { field: "wasm.mode" })?;
    Ok(WasmSpec {
        commands: accumulator.commands,
        hooks: accumulator.hooks,
        mode,
        path,
    })
}

/// Applies one direct field inside a `config_section` block to `accumulator`.
fn apply_config_section_field(
    accumulator: &mut ConfigSectionAccumulator,
    seen_mask: &mut u16,
    field: &FieldNode,
) -> Result<(), PluginError> {
    let line = field.location().line;
    match field.name.as_str() {
        "section" => {
            args::mark_unique_field(seen_mask, SEEN_BIT_0, "section", line)?;
            let raw = args::single_bare_argument(field)?;
            if !is_valid_config_section_suffix(raw) {
                return Err(PluginError::ManifestInvalidValue { line });
            }
            accumulator.section = Some(raw.to_owned());
        }
        "storage_bucket" => {
            args::mark_unique_field(seen_mask, SEEN_BIT_1, "storage_bucket", line)?;
            let raw = args::single_bare_argument(field)?;
            accumulator.storage_bucket = SettingsSectionBucket::from_str_name(raw)
                .ok_or(PluginError::ManifestInvalidValue { line })?;
        }
        "description" => {
            args::mark_unique_field(seen_mask, SEEN_BIT_2, "description", line)?;
            let raw = args::single_quoted_argument(field)?;
            validate::validate_non_empty_text(raw, MAX_MANIFEST_DESCRIPTION_SCALARS, line)?;
            accumulator.description = Some(raw.to_owned());
        }
        "auto_form" => {
            args::mark_unique_field(seen_mask, SEEN_BIT_3, "auto_form", line)?;
            accumulator.auto_form = args::parse_bool_argument(field)?;
        }
        "settings_title" => {
            args::mark_unique_field(seen_mask, SEEN_BIT_4, "settings_title", line)?;
            let raw = args::single_quoted_argument(field)?;
            validate::validate_non_empty_text(raw, MAX_MANIFEST_NAME_SCALARS, line)?;
            accumulator.settings_title = Some(raw.to_owned());
        }
        "settings_order" => {
            args::mark_unique_field(seen_mask, SEEN_BIT_5, "settings_order", line)?;
            accumulator.settings_order = Some(args::parse_u32_argument(field)?);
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

/// Applies one direct field inside a `sync` block to `rules`.
fn apply_sync_field(
    rules: &mut SyncRuleSpec,
    seen_mask: &mut u16,
    field: &FieldNode,
) -> Result<(), PluginError> {
    let line = field.location().line;
    match field.name.as_str() {
        "strategy" => {
            args::mark_unique_field(seen_mask, SEEN_BIT_0, "strategy", line)?;
            let raw = args::single_bare_argument(field)?;
            rules.strategy = SyncStrategy::from_str_name(raw)
                .ok_or(PluginError::ManifestInvalidValue { line })?;
        }
        "on_conflict" => {
            args::mark_unique_field(seen_mask, SEEN_BIT_1, "on_conflict", line)?;
            let raw = args::single_bare_argument(field)?;
            rules.on_conflict = ConflictResolutionPolicy::from_str_name(raw)
                .ok_or(PluginError::ManifestInvalidValue { line })?;
        }
        "watch_external_changes" => {
            args::mark_unique_field(seen_mask, SEEN_BIT_2, "watch_external_changes", line)?;
            let raw = args::single_bare_argument(field)?;
            rules.watch_external_changes = ExternalChangePolicy::from_str_name(raw)
                .ok_or(PluginError::ManifestInvalidValue { line })?;
        }
        "memory_authority" => {
            args::mark_unique_field(seen_mask, SEEN_BIT_3, "memory_authority", line)?;
            let raw = args::single_bare_argument(field)?;
            rules.memory_authority = MemoryAuthority::from_str_name(raw)
                .ok_or(PluginError::ManifestInvalidValue { line })?;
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

/// Applies one direct field inside a `vault_seed` block to `accumulator`.
fn apply_vault_seed_field(
    accumulator: &mut VaultSeedAccumulator,
    seen_mask: &mut u16,
    field: &FieldNode,
) -> Result<(), PluginError> {
    let line = field.location().line;
    match field.name.as_str() {
        "source" => {
            args::mark_unique_field(seen_mask, SEEN_BIT_0, "source", line)?;
            accumulator.source = Some(paths::validate_manifest_runtime_path(
                args::single_quoted_argument(field)?,
            )?);
        }
        "target" => {
            args::mark_unique_field(seen_mask, SEEN_BIT_1, "target", line)?;
            accumulator.target = Some(paths::validate_vault_seed_target_path(
                args::single_quoted_argument(field)?,
            )?);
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

/// Applies one direct field inside a `wasm` block to `accumulator`.
fn apply_wasm_field(
    accumulator: &mut WasmAccumulator,
    seen_mask: &mut u16,
    field: &FieldNode,
) -> Result<(), PluginError> {
    let line = field.location().line;
    match field.name.as_str() {
        "path" => {
            args::mark_unique_field(seen_mask, SEEN_BIT_0, "path", line)?;
            accumulator.path = Some(paths::validate_manifest_runtime_path(
                args::single_quoted_argument(field)?,
            )?);
        }
        "mode" => {
            args::mark_unique_field(seen_mask, SEEN_BIT_1, "mode", line)?;
            let raw = args::single_bare_argument(field)?;
            accumulator.mode = Some(
                WasmDependencyMode::from_str_name(raw)
                    .ok_or(PluginError::ManifestInvalidValue { line })?,
            );
        }
        "commands" => {
            args::mark_unique_field(seen_mask, SEEN_BIT_2, "commands", line)?;
            accumulator.commands = parse_wasm_commands_field(field)?;
        }
        "hooks" => {
            args::mark_unique_field(seen_mask, SEEN_BIT_3, "hooks", line)?;
            accumulator.hooks = parse_wasm_hooks_field(field)?;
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

/// Parses a `commands` `BareWord` list inside `wasm`, rejecting invalid or duplicate names.
fn parse_wasm_commands_field(field: &FieldNode) -> Result<Vec<String>, PluginError> {
    let line = field.location().line;
    if field.arguments.len() > MAX_MANIFEST_WASM_COMMANDS {
        return Err(PluginError::ManifestLimitExceeded {
            limit: MAX_MANIFEST_WASM_COMMANDS,
        });
    }
    let mut parsed = Vec::with_capacity(field.arguments.len());
    let mut seen = HashSet::with_capacity(field.arguments.len());
    for token in &field.arguments {
        let ArgumentToken::BareWord(raw) = token else {
            return Err(PluginError::ManifestInvalidValue { line });
        };
        if !is_valid_lowercase_identifier(raw) {
            return Err(PluginError::InvalidCommandName);
        }
        if !seen.insert(raw.as_str()) {
            return Err(PluginError::ManifestInvalidValue { line });
        }
        parsed.push(raw.clone());
    }
    Ok(parsed)
}

/// Parses a `hooks` `BareWord` list inside `wasm`, rejecting unknown or duplicate hook kinds.
fn parse_wasm_hooks_field(field: &FieldNode) -> Result<Vec<SyncHookKind>, PluginError> {
    let line = field.location().line;
    if field.arguments.len() > MAX_MANIFEST_WASM_HOOKS {
        return Err(PluginError::ManifestLimitExceeded {
            limit: MAX_MANIFEST_WASM_HOOKS,
        });
    }
    let mut parsed = Vec::with_capacity(field.arguments.len());
    let mut seen_mask: u8 = 0;
    for token in &field.arguments {
        let ArgumentToken::BareWord(raw) = token else {
            return Err(PluginError::ManifestInvalidValue { line });
        };
        let hook =
            SyncHookKind::from_str_name(raw).ok_or(PluginError::ManifestInvalidValue { line })?;
        let bit = validate::sync_hook_bit(hook);
        if (seen_mask & bit) != 0 {
            return Err(PluginError::ManifestInvalidValue { line });
        }
        seen_mask |= bit;
        parsed.push(hook);
    }
    Ok(parsed)
}
