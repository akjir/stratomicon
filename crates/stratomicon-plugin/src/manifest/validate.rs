// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Structural, handler, UI, ruleset, and WebAssembly validation helpers for `plugin.nom` manifests.

use std::collections::HashSet;

use stratomicon_library::semver::is_valid_semver;
use stratomicon_library::{
    is_valid_config_section_suffix,
    is_valid_custom_element_tag as library_is_valid_custom_element_tag, is_valid_entity_id,
    is_valid_lowercase_directive, is_valid_lowercase_identifier, is_valid_plugin_id,
    is_validly_prefixed_directive,
};

use crate::error::{self, PluginError};
use crate::manifest::paths;
use crate::manifest::types::{
    BlockHandlerSpec, ConfigSectionSpec, EntityHandlerSpec, FileHandlerSpec, LinkHandlerSpec,
    LinkTargetKind, PluginManifest, PluginOrigin, PluginPermission, RulesetDeclSpec,
    ThumbnailProviderSpec, UiRegion, UiSlotSpec, UiSpec, VaultSeedSpec, ViewDeclSpec, WasmMode,
    WasmSpec, WindowCapability, MAX_MANIFEST_BLOCK_HANDLERS, MAX_MANIFEST_CONFIG_SECTIONS,
    MAX_MANIFEST_DEPENDENCIES, MAX_MANIFEST_DESCRIPTION_SCALARS, MAX_MANIFEST_ENTITY_HANDLERS,
    MAX_MANIFEST_FILE_HANDLERS, MAX_MANIFEST_FILE_HANDLER_EXTENSIONS,
    MAX_MANIFEST_FILE_HANDLER_MIME_TYPES, MAX_MANIFEST_GLOBAL_DOMAINS,
    MAX_MANIFEST_HANDLER_TARGETS, MAX_MANIFEST_LINK_HANDLERS, MAX_MANIFEST_NAME_SCALARS,
    MAX_MANIFEST_PERMISSIONS, MAX_MANIFEST_RULESETS, MAX_MANIFEST_SLOT_CAPABILITIES,
    MAX_MANIFEST_THUMBNAIL_PROVIDERS, MAX_MANIFEST_UI_SLOTS, MAX_MANIFEST_VAULT_SEEDS,
    MAX_MANIFEST_VIEWS, MAX_MANIFEST_WASM_COMMANDS, MAX_MANIFEST_WASM_HOOKS, MAX_WINDOW_MIN_HEIGHT,
    MAX_WINDOW_MIN_WIDTH, MIN_WINDOW_MIN_HEIGHT, MIN_WINDOW_MIN_WIDTH, PLUGIN_MANIFEST_FILE_NAME,
    PLUGIN_SPEC_VERSION,
};
use crate::sync_contract::SyncHookKind;

impl PluginManifest {
    /// Validates all manifest fields, identifiers, relative paths, cross-field rules, and bounds.
    ///
    /// # Errors
    ///
    /// Returns [`PluginError`] if any identifier, version, origin rule, path, or bound fails.
    pub fn validate(&self) -> Result<(), PluginError> {
        self.validate_inner(false)
    }

    /// Validates all manifest fields when `version` was already verified during manifest parsing.
    pub(crate) fn validate_with_parsed_version(&self) -> Result<(), PluginError> {
        self.validate_inner(true)
    }

    /// Shared structural and cross-field manifest validator with optional `SemVer` re-check skip.
    fn validate_inner(&self, version_already_parsed: bool) -> Result<(), PluginError> {
        if self.plugin_spec != PLUGIN_SPEC_VERSION {
            return Err(PluginError::UnsupportedPluginSpec {
                found: error::sanitize_spec_token(&self.plugin_spec),
                line: 1,
            });
        }
        if !is_valid_entity_id(&self.entity_id) {
            return Err(PluginError::ManifestInvalidValue { line: 1 });
        }
        if !is_valid_plugin_identifier(&self.id) {
            return Err(PluginError::InvalidIdentifier);
        }
        validate_display_text(&self.name, MAX_MANIFEST_NAME_SCALARS, "name")?;
        if exceeds_scalar_limit(&self.description, MAX_MANIFEST_DESCRIPTION_SCALARS) {
            return Err(PluginError::ManifestLimitExceeded {
                limit: MAX_MANIFEST_DESCRIPTION_SCALARS,
            });
        }
        if self.version.trim().is_empty() {
            return Err(PluginError::ManifestMissingField { field: "version" });
        }
        if !version_already_parsed && !is_valid_semver(&self.version) {
            return Err(PluginError::InvalidVersion);
        }
        validate_permissions_list(&self.permissions)?;
        validate_requires(&self.requires, &self.id, self.required)?;
        if self.origin == PluginOrigin::External && self.uses_core_only_features() {
            return Err(PluginError::OriginMismatch);
        }
        validate_ui_slots(&self.ui_slots, self.ui.is_some())?;
        validate_file_handlers(&self.file_handlers, &self.ui_slots, self.ui.is_some())?;
        validate_link_handlers(&self.link_handlers, &self.ui_slots, self.ui.is_some())?;
        validate_optional_ui(
            self.ui.as_ref(),
            !self.file_handlers.is_empty() && self.ui_slots.is_empty(),
        )?;
        validate_entity_handlers(
            &self.entity_handlers,
            &self.id,
            self.origin,
            self.required,
            self.ui.is_some(),
        )?;
        validate_block_handlers(
            &self.block_handlers,
            &self.id,
            self.origin,
            self.required,
            self.ui.is_some(),
        )?;
        validate_optional_wasm(self.wasm.as_ref())?;
        validate_thumbnail_providers(
            &self.thumbnail_providers,
            self.wasm.as_ref(),
            self.has_permission(PluginPermission::WasmExecute),
        )?;
        validate_rulesets(&self.rulesets)?;
        validate_views(&self.views)?;
        validate_global_domains(
            &self.global_read_domains,
            global_read_domain_bit,
            self.has_permission(PluginPermission::SettingsRead),
        )?;
        validate_global_domains(
            &self.global_write_domains,
            global_write_domain_bit,
            self.has_permission(PluginPermission::SettingsWrite),
        )?;
        validate_config_sections(
            &self.config_sections,
            !self.rulesets.is_empty(),
            self.has_permission(PluginPermission::SettingsRead),
            self.has_permission(PluginPermission::SettingsWrite),
        )?;
        validate_vault_seeds(&self.vault_seeds)?;
        if self.required && self.wasm_mode() == WasmMode::Required {
            return Err(PluginError::ManifestInvalidValue { line: 1 });
        }
        Ok(())
    }
}

/// Validates a custom HTML element tag name (`[a-z][a-z0-9-]*-[a-z0-9-]*[a-z0-9]`, `3..=64` bytes).
#[must_use]
pub fn is_valid_custom_element_tag(candidate: &str) -> bool {
    library_is_valid_custom_element_tag(candidate)
}

/// Validates a canonical `STRAT-PLUGIN 0.5.0` plugin ID (`[a-z][a-z0-9-]{0,31}`, zero `_`, `!= "core"`).
#[must_use]
pub fn is_valid_plugin_identifier(candidate: &str) -> bool {
    is_valid_plugin_id(candidate)
}

/// Maps a Core-only readable Global Store domain to its unique deduplication bit, returning
/// `None` for host-only or unknown domains (`STRAT-PLUGIN-004`).
#[must_use]
pub(crate) fn global_read_domain_bit(candidate: &str) -> Option<u8> {
    match candidate {
        "app" => Some(1 << 0),
        "core" => Some(1 << 1),
        "editor" => Some(1 << 2),
        "global" => Some(1 << 3),
        "history" => Some(1 << 4),
        "logging" => Some(1 << 5),
        "sync" => Some(1 << 6),
        "thumbnails" => Some(1 << 7),
        _ => None,
    }
}

/// Maps a Core-only writable Global Store domain to its unique deduplication bit, returning
/// `None` for read-only, host-only, or unknown domains (`STRAT-PLUGIN-004`).
#[must_use]
pub(crate) fn global_write_domain_bit(candidate: &str) -> Option<u8> {
    match candidate {
        "editor" => Some(1 << 0),
        "history" => Some(1 << 1),
        "logging" => Some(1 << 2),
        "sync" => Some(1 << 3),
        _ => None,
    }
}

/// Returns true when `directive` is a reserved Layer 1 or meta-schema directive name.
#[must_use]
pub(crate) fn is_reserved_handler_directive(directive: &str) -> bool {
    matches!(directive, "NOM" | "deleted" | "ruleset")
}

/// Normalizes a dot-prefixed extension string (`".pdf"`) rejecting `.nom` and invalid syntax.
pub(crate) fn normalize_extension(raw: &str, line: usize) -> Result<String, PluginError> {
    let Some(stripped) = raw.strip_prefix('.') else {
        return Err(PluginError::ManifestInvalidValue { line });
    };
    if !paths::is_valid_extension_body(stripped) {
        return Err(PluginError::ManifestInvalidValue { line });
    }
    Ok(format!(".{}", stripped.to_ascii_lowercase()))
}

/// Parses and validates a single MIME type (`type/subtype`, `3..=128` bytes, ASCII `[a-z0-9.+_-]`).
pub(crate) fn normalize_mime_type(raw: &str, line: usize) -> Result<String, PluginError> {
    if raw.len() < 3 || raw.len() > 128 || raw.trim() != raw {
        return Err(PluginError::ManifestInvalidValue { line });
    }
    let lowered = raw.to_ascii_lowercase();
    if !is_valid_normalized_mime_type(&lowered) {
        return Err(PluginError::ManifestInvalidValue { line });
    }
    Ok(lowered)
}

/// Maps each [`PluginPermission`] variant to its unique deduplication bit.
pub(crate) const fn permission_bit(permission: PluginPermission) -> u32 {
    match permission {
        PluginPermission::CacheRead => 1 << 19,
        PluginPermission::CacheWrite => 1 << 20,
        PluginPermission::ClipboardRead => 1 << 13,
        PluginPermission::ClipboardWrite => 1 << 14,
        PluginPermission::FileRead => 1 << 2,
        PluginPermission::FileWrite => 1 << 3,
        PluginPermission::LogManage => 1 << 4,
        PluginPermission::LogRead => 1 << 5,
        PluginPermission::OsLaunch => 1 << 6,
        PluginPermission::SecretsRead => 1 << 17,
        PluginPermission::SecretsWrite => 1 << 18,
        PluginPermission::SettingsRead => 1 << 0,
        PluginPermission::SettingsWrite => 1 << 1,
        PluginPermission::SyncManage => 1 << 12,
        PluginPermission::SyncRules => 1 << 7,
        PluginPermission::SystemDevicesManage => 1 << 15,
        PluginPermission::SystemDevicesRead => 1 << 16,
        PluginPermission::SystemFsRead => 1 << 8,
        PluginPermission::SystemFsTrash => 1 << 9,
        PluginPermission::SystemFsWrite => 1 << 10,
        PluginPermission::WasmExecute => 1 << 11,
    }
}

/// Maps each [`SyncHookKind`] variant to its unique deduplication bit.
pub(crate) const fn sync_hook_bit(hook: SyncHookKind) -> u8 {
    match hook {
        SyncHookKind::OnExternalChange => 1 << 0,
        SyncHookKind::OnFileRead => 1 << 1,
        SyncHookKind::OnSyncConflict => 1 << 2,
    }
}

/// Validates that `text` is non-blank and fits within `max_scalars` Unicode scalar values.
pub(crate) fn validate_non_blank_text(
    text: &str,
    max_scalars: usize,
    line: usize,
) -> Result<(), PluginError> {
    if text.trim().is_empty() {
        return Err(PluginError::ManifestInvalidValue { line });
    }
    if exceeds_scalar_limit(text, max_scalars) {
        return Err(PluginError::ManifestLimitExceeded { limit: max_scalars });
    }
    Ok(())
}

/// Validates that `text` is non-empty and fits within `max_scalars` Unicode scalar values.
pub(crate) fn validate_non_empty_text(
    text: &str,
    max_scalars: usize,
    line: usize,
) -> Result<(), PluginError> {
    if text.is_empty() {
        return Err(PluginError::ManifestInvalidValue { line });
    }
    if exceeds_scalar_limit(text, max_scalars) {
        return Err(PluginError::ManifestLimitExceeded { limit: max_scalars });
    }
    Ok(())
}

/// Maps each [`WindowCapability`] variant to its unique deduplication bit.
pub(crate) const fn window_capability_bit(capability: WindowCapability) -> u8 {
    match capability {
        WindowCapability::NomEntityHost => 1 << 0,
        WindowCapability::VaultFileHost => 1 << 1,
    }
}

/// Returns true when `text` contains strictly more than `max_scalars` Unicode scalar values,
/// short-circuiting on byte length and capping iteration at `max_scalars + 1`.
fn exceeds_scalar_limit(text: &str, max_scalars: usize) -> bool {
    text.len() > max_scalars
        && text.chars().take(max_scalars.saturating_add(1)).count() > max_scalars
}

/// Returns true when every byte of a MIME type or subtype part uses ASCII `[a-z0-9.+_-]`.
fn is_valid_mime_part(part: &str) -> bool {
    part.bytes().all(|byte| {
        byte.is_ascii_lowercase()
            || byte.is_ascii_digit()
            || matches!(byte, b'.' | b'+' | b'_' | b'-')
    })
}

/// Returns true when `raw` is a canonical lowercase MIME type (`type/subtype`, `3..=128` bytes,
/// ASCII `[a-z0-9.+_-]`, zero whitespace or uppercase bytes).
fn is_valid_normalized_mime_type(raw: &str) -> bool {
    if raw.len() < 3 || raw.len() > 128 {
        return false;
    }
    let Some((media_type, subtype)) = raw.split_once('/') else {
        return false;
    };
    !media_type.is_empty()
        && !subtype.is_empty()
        && is_valid_mime_part(media_type)
        && is_valid_mime_part(subtype)
}

/// Maps each [`LinkTargetKind`] variant to its unique deduplication bit.
const fn link_target_bit(target: LinkTargetKind) -> u8 {
    match target {
        LinkTargetKind::LocalPath => 1 << 0,
        LinkTargetKind::Url => 1 << 1,
    }
}

/// Validates `applies_to` targets for one `block_handler` without nested manifest loops.
fn validate_block_handler_targets<'a>(
    directive: &'a str,
    applies_to: &'a [String],
    seen_pairs: &mut HashSet<(&'a str, &'a str)>,
    seen_wildcards: &mut HashSet<&'a str>,
    seen_explicit: &mut HashSet<&'a str>,
) -> Result<(), PluginError> {
    if applies_to.is_empty() {
        return Err(PluginError::ManifestInvalidValue { line: 1 });
    }
    if applies_to.len() > MAX_MANIFEST_HANDLER_TARGETS {
        return Err(PluginError::ManifestLimitExceeded {
            limit: MAX_MANIFEST_HANDLER_TARGETS,
        });
    }
    let mut has_wildcard = false;
    let mut has_explicit = false;
    for target in applies_to {
        validate_single_block_target(
            directive,
            target.as_str(),
            &mut has_wildcard,
            &mut has_explicit,
            seen_pairs,
            seen_wildcards,
            seen_explicit,
        )?;
    }
    Ok(())
}

/// Validates declared `block_handler` entries for bounds, `ui` prerequisite, namespace, and non-overlapping targets.
fn validate_block_handlers(
    handlers: &[BlockHandlerSpec],
    plugin_id: &str,
    origin: PluginOrigin,
    required: bool,
    has_ui: bool,
) -> Result<(), PluginError> {
    if handlers.len() > MAX_MANIFEST_BLOCK_HANDLERS {
        return Err(PluginError::ManifestLimitExceeded {
            limit: MAX_MANIFEST_BLOCK_HANDLERS,
        });
    }
    if !handlers.is_empty() && !has_ui {
        return Err(PluginError::ManifestMissingField { field: "ui" });
    }
    let mut seen_pairs: HashSet<(&str, &str)> = HashSet::with_capacity(handlers.len());
    let mut seen_wildcards: HashSet<&str> = HashSet::new();
    let mut seen_explicit: HashSet<&str> = HashSet::new();
    for handler in handlers {
        validate_handler_directive(&handler.directive, plugin_id, origin, required)?;
        if !is_valid_custom_element_tag(&handler.tag_name) {
            return Err(PluginError::ManifestInvalidValue { line: 1 });
        }
        validate_block_handler_targets(
            &handler.directive,
            &handler.applies_to,
            &mut seen_pairs,
            &mut seen_wildcards,
            &mut seen_explicit,
        )?;
    }
    Ok(())
}

/// Validates `config_section` bounds, suffix syntax, uniqueness, optional descriptions, and
/// `auto_form` prerequisites (`settings:read`, `settings:write`, and at least one `ruleset_file`).
fn validate_config_sections(
    sections: &[ConfigSectionSpec],
    has_rulesets: bool,
    has_settings_read: bool,
    has_settings_write: bool,
) -> Result<(), PluginError> {
    if sections.len() > MAX_MANIFEST_CONFIG_SECTIONS {
        return Err(PluginError::ManifestLimitExceeded {
            limit: MAX_MANIFEST_CONFIG_SECTIONS,
        });
    }
    let mut seen_sections = HashSet::with_capacity(sections.len());
    for section_spec in sections {
        if !is_valid_config_section_suffix(&section_spec.section)
            || !seen_sections.insert(section_spec.section.as_str())
        {
            return Err(PluginError::ManifestInvalidValue { line: 1 });
        }
        if let Some(description) = &section_spec.description {
            validate_non_empty_text(description, MAX_MANIFEST_DESCRIPTION_SCALARS, 1)?;
        }
        if let Some(title) = &section_spec.settings_title {
            validate_non_empty_text(title, MAX_MANIFEST_NAME_SCALARS, 1)?;
        }
        if section_spec.auto_form && (!has_rulesets || !has_settings_read || !has_settings_write) {
            return Err(PluginError::ManifestInvalidValue { line: 1 });
        }
    }
    Ok(())
}

/// Validates a required non-blank display label against a Unicode scalar length cap.
fn validate_display_text(
    text: &str,
    max_scalars: usize,
    field: &'static str,
) -> Result<(), PluginError> {
    if text.trim().is_empty() {
        return Err(PluginError::ManifestMissingField { field });
    }
    if exceeds_scalar_limit(text, max_scalars) {
        return Err(PluginError::ManifestLimitExceeded { limit: max_scalars });
    }
    Ok(())
}

/// Validates declared `entity_handler` entries for bounds, `ui` prerequisite, namespace, and uniqueness.
fn validate_entity_handlers(
    handlers: &[EntityHandlerSpec],
    plugin_id: &str,
    origin: PluginOrigin,
    required: bool,
    has_ui: bool,
) -> Result<(), PluginError> {
    if handlers.len() > MAX_MANIFEST_ENTITY_HANDLERS {
        return Err(PluginError::ManifestLimitExceeded {
            limit: MAX_MANIFEST_ENTITY_HANDLERS,
        });
    }
    if !handlers.is_empty() && !has_ui {
        return Err(PluginError::ManifestMissingField { field: "ui" });
    }
    let mut seen_directives = HashSet::with_capacity(handlers.len());
    for handler in handlers {
        validate_handler_directive(&handler.directive, plugin_id, origin, required)?;
        if !is_valid_custom_element_tag(&handler.tag_name)
            || !seen_directives.insert(handler.directive.as_str())
        {
            return Err(PluginError::ManifestInvalidValue { line: 1 });
        }
    }
    Ok(())
}

/// Validates declared `file_handler` entries against bounds, non-`.nom` extensions, MIME types, and optional `window_slot`.
fn validate_file_handlers(
    handlers: &[FileHandlerSpec],
    ui_slots: &[UiSlotSpec],
    has_ui: bool,
) -> Result<(), PluginError> {
    if handlers.len() > MAX_MANIFEST_FILE_HANDLERS {
        return Err(PluginError::ManifestLimitExceeded {
            limit: MAX_MANIFEST_FILE_HANDLERS,
        });
    }
    for handler in handlers {
        if handler.extensions.is_empty() && handler.mime_types.is_empty() {
            return Err(PluginError::ManifestMissingField {
                field: "extensions",
            });
        }
        validate_handler_extensions(&handler.extensions)?;
        validate_handler_mime_types(&handler.mime_types)?;
        if let Some(window_slot) = &handler.window_slot {
            if !is_valid_lowercase_identifier(window_slot) {
                return Err(PluginError::ManifestInvalidValue { line: 1 });
            }
            let Some(slot) = ui_slots
                .iter()
                .find(|slot| slot.region == UiRegion::Window && slot.id == *window_slot)
            else {
                return Err(PluginError::ManifestInvalidValue { line: 1 });
            };
            if !has_ui && slot.entry.is_none() {
                return Err(PluginError::ManifestMissingField { field: "ui" });
            }
        }
    }
    Ok(())
}

/// Validates Core-only `global_read_domains` or `global_write_domains` bounds, closed allowlist
/// membership, uniqueness, and required settings capability permission.
fn validate_global_domains(
    domains: &[String],
    domain_bit: fn(&str) -> Option<u8>,
    has_required_permission: bool,
) -> Result<(), PluginError> {
    if domains.len() > MAX_MANIFEST_GLOBAL_DOMAINS {
        return Err(PluginError::ManifestLimitExceeded {
            limit: MAX_MANIFEST_GLOBAL_DOMAINS,
        });
    }
    let mut seen_mask: u8 = 0;
    for domain_name in domains {
        let Some(bit) = domain_bit(domain_name) else {
            return Err(PluginError::ManifestInvalidValue { line: 1 });
        };
        if (seen_mask & bit) != 0 {
            return Err(PluginError::ManifestInvalidValue { line: 1 });
        }
        seen_mask |= bit;
    }
    if !domains.is_empty() && !has_required_permission {
        return Err(PluginError::ManifestInvalidValue { line: 1 });
    }
    Ok(())
}

/// Validates a handler directive name and External/Optional-Core `<plugin_id>::` namespace ownership (`STRAT-PLUGIN-005`).
fn validate_handler_directive(
    directive: &str,
    plugin_id: &str,
    origin: PluginOrigin,
    required: bool,
) -> Result<(), PluginError> {
    if is_reserved_handler_directive(directive) || !is_valid_lowercase_directive(directive) {
        return Err(PluginError::ManifestInvalidValue { line: 1 });
    }
    if (origin == PluginOrigin::External || !required)
        && !is_validly_prefixed_directive(directive, plugin_id)
    {
        return Err(PluginError::InvalidDirectiveNamespace);
    }
    Ok(())
}

/// Validates canonical lowercase dot-prefixed non-`.nom` extensions inside one [`FileHandlerSpec`].
fn validate_handler_extensions(extensions: &[String]) -> Result<(), PluginError> {
    if extensions.len() > MAX_MANIFEST_FILE_HANDLER_EXTENSIONS {
        return Err(PluginError::ManifestLimitExceeded {
            limit: MAX_MANIFEST_FILE_HANDLER_EXTENSIONS,
        });
    }
    let mut seen = HashSet::with_capacity(extensions.len());
    for extension in extensions {
        let Some(stripped) = extension.strip_prefix('.') else {
            return Err(PluginError::ManifestInvalidValue { line: 1 });
        };
        if stripped.bytes().any(|byte| byte.is_ascii_uppercase())
            || !paths::is_valid_extension_body(stripped)
            || !seen.insert(extension.as_str())
        {
            return Err(PluginError::ManifestInvalidValue { line: 1 });
        }
    }
    Ok(())
}

/// Validates canonical lowercase MIME type syntax and uniqueness inside one [`FileHandlerSpec`].
fn validate_handler_mime_types(mime_types: &[String]) -> Result<(), PluginError> {
    if mime_types.len() > MAX_MANIFEST_FILE_HANDLER_MIME_TYPES {
        return Err(PluginError::ManifestLimitExceeded {
            limit: MAX_MANIFEST_FILE_HANDLER_MIME_TYPES,
        });
    }
    let mut seen = HashSet::with_capacity(mime_types.len());
    for mime_type in mime_types {
        if !is_valid_normalized_mime_type(mime_type) || !seen.insert(mime_type.as_str()) {
            return Err(PluginError::ManifestInvalidValue { line: 1 });
        }
    }
    Ok(())
}

/// Validates declared `link_handler` entries against bounds, targets uniqueness, `ui`/slot entry, and `window_slot`.
fn validate_link_handlers(
    handlers: &[LinkHandlerSpec],
    ui_slots: &[UiSlotSpec],
    has_ui: bool,
) -> Result<(), PluginError> {
    if handlers.len() > MAX_MANIFEST_LINK_HANDLERS {
        return Err(PluginError::ManifestLimitExceeded {
            limit: MAX_MANIFEST_LINK_HANDLERS,
        });
    }
    for handler in handlers {
        if handler.targets.is_empty() {
            return Err(PluginError::ManifestMissingField { field: "targets" });
        }
        let mut seen_targets: u8 = 0;
        for &target in &handler.targets {
            let bit = link_target_bit(target);
            if (seen_targets & bit) != 0 {
                return Err(PluginError::ManifestInvalidValue { line: 1 });
            }
            seen_targets |= bit;
        }
        if !is_valid_lowercase_identifier(&handler.window_slot) {
            return Err(PluginError::ManifestInvalidValue { line: 1 });
        }
        let Some(slot) = ui_slots
            .iter()
            .find(|slot| slot.region == UiRegion::Window && slot.id == handler.window_slot)
        else {
            return Err(PluginError::ManifestInvalidValue { line: 1 });
        };
        if !has_ui && slot.entry.is_none() {
            return Err(PluginError::ManifestMissingField { field: "ui" });
        }
    }
    Ok(())
}

/// Validates optional UI specification paths, file extensions, and custom-element tag name.
fn validate_optional_ui(
    ui_spec: Option<&UiSpec>,
    require_tag_name: bool,
) -> Result<(), PluginError> {
    let Some(spec) = ui_spec else {
        return Ok(());
    };
    let entry = paths::validate_manifest_runtime_path_str(&spec.entry)?;
    if !(paths::has_non_empty_extension(entry, ".js")
        || paths::has_non_empty_extension(entry, ".mjs"))
    {
        return Err(PluginError::InvalidRelativePath);
    }
    if let Some(styles) = &spec.styles {
        let normalized_styles = paths::validate_manifest_runtime_path_str(styles)?;
        if !paths::has_non_empty_extension(normalized_styles, ".css") {
            return Err(PluginError::InvalidRelativePath);
        }
    }
    match &spec.tag_name {
        Some(tag_name) => {
            if !is_valid_custom_element_tag(tag_name) {
                return Err(PluginError::ManifestInvalidValue { line: 1 });
            }
        }
        None if require_tag_name => {
            return Err(PluginError::ManifestMissingField { field: "tag_name" });
        }
        None => {}
    }
    Ok(())
}

/// Validates optional WASM specification path, command identifiers, and hook uniqueness.
fn validate_optional_wasm(wasm_spec: Option<&WasmSpec>) -> Result<(), PluginError> {
    let Some(spec) = wasm_spec else {
        return Ok(());
    };
    let normalized = paths::validate_manifest_runtime_path_str(&spec.path)?;
    if !paths::has_non_empty_extension(normalized, ".wasm") {
        return Err(PluginError::InvalidRelativePath);
    }
    if spec.commands.len() > MAX_MANIFEST_WASM_COMMANDS {
        return Err(PluginError::ManifestLimitExceeded {
            limit: MAX_MANIFEST_WASM_COMMANDS,
        });
    }
    let mut seen_commands = HashSet::with_capacity(spec.commands.len());
    for command in &spec.commands {
        if !is_valid_lowercase_identifier(command) {
            return Err(PluginError::InvalidCommandName);
        }
        if !seen_commands.insert(command.as_str()) {
            return Err(PluginError::ManifestInvalidValue { line: 1 });
        }
    }
    if spec.hooks.len() > MAX_MANIFEST_WASM_HOOKS {
        return Err(PluginError::ManifestLimitExceeded {
            limit: MAX_MANIFEST_WASM_HOOKS,
        });
    }
    let mut seen_hooks: u8 = 0;
    for hook in &spec.hooks {
        let bit = sync_hook_bit(*hook);
        if (seen_hooks & bit) != 0 {
            return Err(PluginError::ManifestInvalidValue { line: 1 });
        }
        seen_hooks |= bit;
    }
    Ok(())
}

/// Validates permission count bounds and uniqueness.
fn validate_permissions_list(permissions: &[PluginPermission]) -> Result<(), PluginError> {
    if permissions.len() > MAX_MANIFEST_PERMISSIONS {
        return Err(PluginError::ManifestLimitExceeded {
            limit: MAX_MANIFEST_PERMISSIONS,
        });
    }
    let mut seen_permissions: u32 = 0;
    for permission in permissions {
        let bit = permission_bit(*permission);
        if (seen_permissions & bit) != 0 {
            return Err(PluginError::ManifestInvalidValue { line: 1 });
        }
        seen_permissions |= bit;
    }
    Ok(())
}

/// Validates declared `requires` plugin dependency identifiers for bounds, syntax, uniqueness,
/// non-self-reference, and mandatory-Core prohibition (`STRAT-PLUGIN-004`).
fn validate_requires(
    dependencies: &[String],
    plugin_id: &str,
    required: bool,
) -> Result<(), PluginError> {
    if dependencies.len() > MAX_MANIFEST_DEPENDENCIES {
        return Err(PluginError::ManifestLimitExceeded {
            limit: MAX_MANIFEST_DEPENDENCIES,
        });
    }
    if required && !dependencies.is_empty() {
        return Err(PluginError::ManifestInvalidValue { line: 1 });
    }
    let mut seen = HashSet::with_capacity(dependencies.len());
    for dependency in dependencies {
        if !is_valid_plugin_identifier(dependency) {
            return Err(PluginError::InvalidIdentifier);
        }
        if dependency == plugin_id || !seen.insert(dependency.as_str()) {
            return Err(PluginError::ManifestInvalidValue { line: 1 });
        }
    }
    Ok(())
}

/// Validates declared `ruleset_file` entries for bounds, `.nom` suffix, non-`plugin.nom`, and uniqueness.
fn validate_rulesets(rulesets: &[RulesetDeclSpec]) -> Result<(), PluginError> {
    if rulesets.len() > MAX_MANIFEST_RULESETS {
        return Err(PluginError::ManifestLimitExceeded {
            limit: MAX_MANIFEST_RULESETS,
        });
    }
    let mut seen_paths = HashSet::with_capacity(rulesets.len());
    for ruleset_spec in rulesets {
        let normalized = paths::validate_manifest_runtime_path_str(&ruleset_spec.path)?;
        if !paths::has_non_empty_extension(normalized, ".nom")
            || normalized.eq_ignore_ascii_case(PLUGIN_MANIFEST_FILE_NAME)
        {
            return Err(PluginError::InvalidRelativePath);
        }
        if !seen_paths.insert(normalized) {
            return Err(PluginError::ManifestInvalidValue { line: 1 });
        }
    }
    Ok(())
}

/// Validates one `applies_to` target entry for a `block_handler` while updating overlap trackers.
fn validate_single_block_target<'a>(
    directive: &'a str,
    target: &'a str,
    has_wildcard: &mut bool,
    has_explicit: &mut bool,
    seen_pairs: &mut HashSet<(&'a str, &'a str)>,
    seen_wildcards: &mut HashSet<&'a str>,
    seen_explicit: &mut HashSet<&'a str>,
) -> Result<(), PluginError> {
    if target == "*" {
        *has_wildcard = true;
        if *has_explicit || seen_explicit.contains(directive) || !seen_wildcards.insert(directive) {
            return Err(PluginError::ManifestInvalidValue { line: 1 });
        }
    } else {
        *has_explicit = true;
        if *has_wildcard
            || is_reserved_handler_directive(target)
            || !is_valid_lowercase_directive(target)
            || seen_wildcards.contains(directive)
        {
            return Err(PluginError::ManifestInvalidValue { line: 1 });
        }
        seen_explicit.insert(directive);
    }
    if !seen_pairs.insert((directive, target)) {
        return Err(PluginError::ManifestInvalidValue { line: 1 });
    }
    Ok(())
}

/// Validates one UI slot entry and records its unique identifier in `seen_ids`.
fn validate_single_ui_slot<'a>(
    slot: &'a UiSlotSpec,
    has_ui: bool,
    seen_ids: &mut HashSet<&'a str>,
) -> Result<(), PluginError> {
    if !is_valid_lowercase_identifier(&slot.id) || !seen_ids.insert(slot.id.as_str()) {
        return Err(PluginError::ManifestInvalidValue { line: 1 });
    }
    validate_display_text(&slot.title, MAX_MANIFEST_NAME_SCALARS, "title")?;
    if slot
        .icon
        .as_deref()
        .is_some_and(|icon| !is_valid_lowercase_identifier(icon))
    {
        return Err(PluginError::ManifestInvalidValue { line: 1 });
    }
    if slot
        .tag_name
        .as_deref()
        .is_some_and(|tag_name| !is_valid_custom_element_tag(tag_name))
    {
        return Err(PluginError::ManifestInvalidValue { line: 1 });
    }
    if let Some(entry) = &slot.entry {
        let normalized_entry = paths::validate_manifest_runtime_path_str(entry)?;
        if !(paths::has_non_empty_extension(normalized_entry, ".js")
            || paths::has_non_empty_extension(normalized_entry, ".mjs"))
        {
            return Err(PluginError::InvalidRelativePath);
        }
    }
    if let Some(styles) = &slot.styles {
        let normalized_styles = paths::validate_manifest_runtime_path_str(styles)?;
        if !paths::has_non_empty_extension(normalized_styles, ".css") {
            return Err(PluginError::InvalidRelativePath);
        }
    }
    if slot.capabilities.len() > MAX_MANIFEST_SLOT_CAPABILITIES {
        return Err(PluginError::ManifestLimitExceeded {
            limit: MAX_MANIFEST_SLOT_CAPABILITIES,
        });
    }
    let mut seen_capabilities: u8 = 0;
    for capability in &slot.capabilities {
        let bit = window_capability_bit(*capability);
        if (seen_capabilities & bit) != 0 {
            return Err(PluginError::ManifestInvalidValue { line: 1 });
        }
        seen_capabilities |= bit;
    }
    if slot.region != UiRegion::Window
        && (slot.window_mode.is_some()
            || !slot.capabilities.is_empty()
            || slot.min_width.is_some()
            || slot.min_height.is_some())
    {
        return Err(PluginError::ManifestInvalidValue { line: 1 });
    }
    if !matches!(slot.region, UiRegion::Window | UiRegion::RibbonAction) && slot.placement.is_some()
    {
        return Err(PluginError::ManifestInvalidValue { line: 1 });
    }
    if slot
        .min_width
        .is_some_and(|width| !(MIN_WINDOW_MIN_WIDTH..=MAX_WINDOW_MIN_WIDTH).contains(&width))
    {
        return Err(PluginError::ManifestInvalidValue { line: 1 });
    }
    if slot
        .min_height
        .is_some_and(|height| !(MIN_WINDOW_MIN_HEIGHT..=MAX_WINDOW_MIN_HEIGHT).contains(&height))
    {
        return Err(PluginError::ManifestInvalidValue { line: 1 });
    }
    if !has_ui && slot.entry.is_none() {
        return Err(PluginError::ManifestMissingField { field: "entry" });
    }
    Ok(())
}

/// Validates declared UI slot identifiers, titles, optional entry/styles/icons/tag names, bounds, and uniqueness.
fn validate_ui_slots(ui_slots: &[UiSlotSpec], has_ui: bool) -> Result<(), PluginError> {
    if ui_slots.len() > MAX_MANIFEST_UI_SLOTS {
        return Err(PluginError::ManifestLimitExceeded {
            limit: MAX_MANIFEST_UI_SLOTS,
        });
    }
    let mut seen_ids = HashSet::with_capacity(ui_slots.len());
    for slot in ui_slots {
        validate_single_ui_slot(slot, has_ui, &mut seen_ids)?;
    }
    Ok(())
}

/// Validates declared `thumbnail_provider` entries against bounds, non-`.nom` extensions/MIME
/// types, required `wasm` block membership, and `wasm:execute` permission.
fn validate_thumbnail_providers(
    providers: &[ThumbnailProviderSpec],
    wasm_spec: Option<&WasmSpec>,
    has_wasm_permission: bool,
) -> Result<(), PluginError> {
    if providers.len() > MAX_MANIFEST_THUMBNAIL_PROVIDERS {
        return Err(PluginError::ManifestLimitExceeded {
            limit: MAX_MANIFEST_THUMBNAIL_PROVIDERS,
        });
    }
    if providers.is_empty() {
        return Ok(());
    }
    if !has_wasm_permission {
        return Err(PluginError::PermissionDenied {
            permission: PluginPermission::WasmExecute.as_str(),
        });
    }
    let Some(wasm) = wasm_spec else {
        return Err(PluginError::ManifestMissingField { field: "wasm" });
    };
    for provider in providers {
        if provider.extensions.is_empty() && provider.mime_types.is_empty() {
            return Err(PluginError::ManifestMissingField {
                field: "extensions",
            });
        }
        validate_handler_extensions(&provider.extensions)?;
        validate_handler_mime_types(&provider.mime_types)?;
        if !is_valid_lowercase_identifier(&provider.wasm_command)
            || !wasm
                .commands
                .iter()
                .any(|declared| declared == &provider.wasm_command)
        {
            return Err(PluginError::InvalidCommandName);
        }
    }
    Ok(())
}

/// Validates declared `view_file` entries for bounds, `.nom` suffix, non-`plugin.nom`, and uniqueness.
fn validate_views(views: &[ViewDeclSpec]) -> Result<(), PluginError> {
    if views.len() > MAX_MANIFEST_VIEWS {
        return Err(PluginError::ManifestLimitExceeded {
            limit: MAX_MANIFEST_VIEWS,
        });
    }
    let mut seen_paths = HashSet::with_capacity(views.len());
    for view_spec in views {
        let normalized = paths::validate_manifest_runtime_path_str(&view_spec.path)?;
        if !paths::has_non_empty_extension(normalized, ".nom")
            || normalized.eq_ignore_ascii_case(PLUGIN_MANIFEST_FILE_NAME)
        {
            return Err(PluginError::InvalidRelativePath);
        }
        if !seen_paths.insert(normalized) {
            return Err(PluginError::ManifestInvalidValue { line: 1 });
        }
    }
    Ok(())
}

/// Validates Core `vault_seed` entries for bounds, runtime `.nom` source, vault-relative `.nom` target, and uniqueness.
fn validate_vault_seeds(seeds: &[VaultSeedSpec]) -> Result<(), PluginError> {
    if seeds.len() > MAX_MANIFEST_VAULT_SEEDS {
        return Err(PluginError::ManifestLimitExceeded {
            limit: MAX_MANIFEST_VAULT_SEEDS,
        });
    }
    let mut seen_sources = HashSet::with_capacity(seeds.len());
    let mut seen_targets = HashSet::with_capacity(seeds.len());
    for seed_spec in seeds {
        let normalized_source = paths::validate_manifest_runtime_path_str(&seed_spec.source)?;
        if !paths::has_non_empty_extension(normalized_source, ".nom")
            || normalized_source.eq_ignore_ascii_case(PLUGIN_MANIFEST_FILE_NAME)
        {
            return Err(PluginError::InvalidRelativePath);
        }
        if !seen_sources.insert(normalized_source) {
            return Err(PluginError::ManifestInvalidValue { line: 1 });
        }
        let normalized_target = paths::validate_vault_seed_target_path_str(&seed_spec.target)?;
        if !seen_targets.insert(normalized_target.to_ascii_lowercase()) {
            return Err(PluginError::ManifestInvalidValue { line: 1 });
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn exceeds_scalar_limit_handles_ascii_and_multibyte_boundaries() {
        assert!(!exceeds_scalar_limit("abc", 3));
        assert!(exceeds_scalar_limit("abcd", 3));
        assert!(!exceeds_scalar_limit("ééé", 3));
        assert!(exceeds_scalar_limit("éééé", 3));
        assert!(!exceeds_scalar_limit("", 0));
        assert!(exceeds_scalar_limit("a", 0));
    }
}
