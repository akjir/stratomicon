// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Structural, path, handler, UI, and WebAssembly validation helpers for `plugin.nom` manifests.

use std::collections::HashSet;

use stratomicon_library::{
    has_unsafe_relative_path_pattern, is_forbidden_control_or_bidi, is_valid_config_section_suffix,
    is_valid_custom_element_tag as library_is_valid_custom_element_tag, is_valid_entity_id,
    is_valid_folder_name, is_valid_lowercase_identifier, is_valid_plugin_id,
    PLUGIN_PACKAGE_EXCLUDED_TOP_DIRS,
};

use crate::error::PluginError;
use crate::manifest::types::{
    BlockHandlerSpec, ConfigSectionSpec, EntityHandlerSpec, FileHandlerSpec, PluginManifest,
    PluginOrigin, PluginPermission, RulesetDeclSpec, UiSlotSpec, UiSpec, VaultSeedSpec, WasmMode,
    WasmSpec, MAX_MANIFEST_BLOCK_HANDLERS, MAX_MANIFEST_CONFIG_SECTIONS,
    MAX_MANIFEST_DESCRIPTION_SCALARS, MAX_MANIFEST_ENTITY_HANDLERS, MAX_MANIFEST_FILE_HANDLERS,
    MAX_MANIFEST_HANDLER_TARGETS, MAX_MANIFEST_NAME_SCALARS, MAX_MANIFEST_PERMISSIONS,
    MAX_MANIFEST_RULESETS, MAX_MANIFEST_UI_SLOTS, MAX_MANIFEST_VAULT_SEEDS,
    MAX_PLUGIN_ASSET_PATH_BYTES, PLUGIN_MANIFEST_FILE_NAME, PLUGIN_SPEC_VERSION,
};
use crate::package::version::PluginVersion;

impl PluginManifest {
    /// Validates all manifest fields, identifiers, relative paths, cross-field rules, and bounds.
    ///
    /// # Errors
    ///
    /// Returns [`PluginError`] if any identifier, version, origin rule, path, or bound fails.
    pub fn validate(&self) -> Result<(), PluginError> {
        self.validate_inner(false)
    }

    /// Validates all manifest fields when `version` was already verified by [`PluginVersion::parse`].
    pub(crate) fn validate_with_parsed_version(&self) -> Result<(), PluginError> {
        self.validate_inner(true)
    }

    /// Shared structural and cross-field manifest validator with optional `PluginVersion` re-parse skip.
    fn validate_inner(&self, version_already_parsed: bool) -> Result<(), PluginError> {
        if self.plugin_spec != PLUGIN_SPEC_VERSION {
            return Err(PluginError::UnsupportedPluginSpec { line: 1 });
        }
        if !is_valid_entity_id(&self.entity_id) {
            return Err(PluginError::ManifestInvalidValue { line: 1 });
        }
        if !is_valid_plugin_identifier(&self.id) {
            return Err(PluginError::InvalidIdentifier);
        }
        validate_display_text(&self.name, MAX_MANIFEST_NAME_SCALARS, "name")?;
        if self.description.chars().count() > MAX_MANIFEST_DESCRIPTION_SCALARS {
            return Err(PluginError::ManifestLimitExceeded {
                limit: MAX_MANIFEST_DESCRIPTION_SCALARS,
            });
        }
        if self.version.trim().is_empty() {
            return Err(PluginError::ManifestMissingField { field: "version" });
        }
        if !version_already_parsed {
            let _ = PluginVersion::parse(&self.version)?;
        }
        validate_permissions_list(&self.permissions)?;
        if self.origin == PluginOrigin::External && self.uses_core_only_features() {
            return Err(PluginError::OriginMismatch);
        }
        validate_file_handlers(&self.file_handlers)?;
        validate_ui_slots(&self.ui_slots)?;
        validate_optional_ui(
            self.ui.as_ref(),
            !self.file_handlers.is_empty() && self.ui_slots.is_empty(),
        )?;
        validate_entity_handlers(
            &self.entity_handlers,
            &self.id,
            self.origin,
            self.ui.is_some(),
        )?;
        validate_block_handlers(
            &self.block_handlers,
            &self.id,
            self.origin,
            self.ui.is_some(),
        )?;
        validate_optional_wasm(self.wasm.as_ref())?;
        validate_rulesets(&self.rulesets)?;
        validate_config_sections(&self.config_sections)?;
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

/// Validates a canonical `STRAT-PLUGIN 0.3.0` plugin ID (`[a-z][a-z0-9-]{0,31}`, zero `_`, `!= "core"`).
#[must_use]
pub fn is_valid_plugin_identifier(candidate: &str) -> bool {
    is_valid_plugin_id(candidate)
}

/// Validates a strict relative path inside a plugin package (`STRAT-PLUGIN-007`).
///
/// Rejects empty strings, leading/trailing whitespace, leading `/`, `./`, or `\`, trailing `/`,
/// backslashes, colons, `.` / `..` / hidden dot-segments, NUL/control/BiDi scalars, and paths
/// longer than `MAX_PLUGIN_ASSET_PATH_BYTES` (`256` bytes).
///
/// # Errors
///
/// Returns [`PluginError::InvalidRelativePath`] on any path syntax or containment violation.
pub fn normalize_plugin_relative_path(raw_path: &str) -> Result<String, PluginError> {
    validate_plugin_relative_path(raw_path).map(str::to_owned)
}

/// Validates a manifest-declared runtime path (`ui.entry`, `ui.styles`, `wasm.path`, `ruleset_file.path`),
/// rejecting excluded top-level development directories (`node_modules`, `target`, `tests`, `wasm`).
///
/// # Errors
///
/// Returns [`PluginError::InvalidRelativePath`] when path rules or dev-tree exclusions fail.
pub fn validate_manifest_runtime_path(raw_path: &str) -> Result<String, PluginError> {
    validate_manifest_runtime_path_str(raw_path).map(str::to_owned)
}

/// Validates a vault-relative `.nom` target path declared by a Core `vault_seed` block.
///
/// # Errors
///
/// Returns [`PluginError::InvalidRelativePath`] when length, containment, segment safety,
/// reserved Windows device names, or `.nom` extension checks fail.
pub fn validate_vault_seed_target_path(raw_path: &str) -> Result<String, PluginError> {
    validate_vault_seed_target_path_str(raw_path).map(str::to_owned)
}

/// Normalizes a dot-prefixed extension string (`".pdf"`) rejecting `.nom` and invalid syntax.
pub(crate) fn normalize_extension(raw: &str, line: usize) -> Result<String, PluginError> {
    let Some(stripped) = raw.strip_prefix('.') else {
        return Err(PluginError::ManifestInvalidValue { line });
    };
    if !is_valid_extension_body(stripped) {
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
    let Some((media_type, subtype)) = lowered.split_once('/') else {
        return Err(PluginError::ManifestInvalidValue { line });
    };
    if media_type.is_empty()
        || subtype.is_empty()
        || subtype.contains('/')
        || !is_valid_mime_part(media_type)
        || !is_valid_mime_part(subtype)
    {
        return Err(PluginError::ManifestInvalidValue { line });
    }
    Ok(lowered)
}

/// Validates a manifest runtime path without allocating when callers only need a borrowed slice.
pub(crate) fn validate_manifest_runtime_path_str(raw_path: &str) -> Result<&str, PluginError> {
    let validated = validate_plugin_relative_path(raw_path)?;
    let top_segment = validated.split('/').next().unwrap_or("");
    if PLUGIN_PACKAGE_EXCLUDED_TOP_DIRS.contains(&top_segment) {
        return Err(PluginError::InvalidRelativePath);
    }
    Ok(validated)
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
    if text.chars().count() > max_scalars {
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
    if text.chars().count() > max_scalars {
        return Err(PluginError::ManifestLimitExceeded { limit: max_scalars });
    }
    Ok(())
}

/// Validates a strict relative path inside a plugin package (`STRAT-PLUGIN-007`) without allocating.
pub(crate) fn validate_plugin_relative_path(raw_path: &str) -> Result<&str, PluginError> {
    if raw_path.is_empty()
        || raw_path.len() > MAX_PLUGIN_ASSET_PATH_BYTES
        || raw_path.trim() != raw_path
        || raw_path.as_bytes().contains(&0)
        || raw_path.starts_with('/')
        || raw_path.starts_with('\\')
        || raw_path.ends_with('/')
        || raw_path.ends_with('\\')
        || raw_path.contains(':')
        || raw_path.contains('\\')
    {
        return Err(PluginError::InvalidRelativePath);
    }

    let mut segment_count: usize = 0;
    for segment in raw_path.split('/') {
        validate_plugin_path_segment(segment)?;
        segment_count += 1;
    }
    if segment_count == 0 {
        return Err(PluginError::InvalidRelativePath);
    }
    Ok(raw_path)
}

/// Validates a vault-relative `.nom` target path without allocating.
pub(crate) fn validate_vault_seed_target_path_str(raw_path: &str) -> Result<&str, PluginError> {
    if raw_path.is_empty()
        || raw_path.len() > MAX_PLUGIN_ASSET_PATH_BYTES
        || raw_path.trim() != raw_path
        || has_unsafe_relative_path_pattern(raw_path)
    {
        return Err(PluginError::InvalidRelativePath);
    }
    for segment in raw_path.split('/') {
        if !is_valid_folder_name(segment) {
            return Err(PluginError::InvalidRelativePath);
        }
    }
    if !has_non_empty_extension(raw_path, ".nom") {
        return Err(PluginError::InvalidRelativePath);
    }
    Ok(raw_path)
}

/// Returns true when `path` ends with `extension` (ASCII case-insensitive) and has a non-empty stem.
fn has_non_empty_extension(path: &str, extension: &str) -> bool {
    let file_name = path.rsplit('/').next().unwrap_or(path);
    let bytes = file_name.as_bytes();
    let extension_bytes = extension.as_bytes();
    bytes.len() > extension_bytes.len()
        && bytes
            .get(bytes.len() - extension_bytes.len()..)
            .is_some_and(|suffix| suffix.eq_ignore_ascii_case(extension_bytes))
}

/// Returns true when `directive` is a reserved Layer 1 or meta-schema directive name.
fn is_reserved_handler_directive(directive: &str) -> bool {
    matches!(directive, "NOM" | "deleted" | "ruleset")
}

/// Returns true when the body after `.` is a valid non-`.nom` file extension token.
fn is_valid_extension_body(stripped: &str) -> bool {
    !stripped.is_empty()
        && stripped.len() <= 32
        && !stripped.eq_ignore_ascii_case("nom")
        && stripped
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-' | b'+'))
}

/// Returns true when every byte of a MIME type or subtype part uses ASCII `[a-z0-9.+_-]`.
fn is_valid_mime_part(part: &str) -> bool {
    part.bytes().all(|byte| {
        byte.is_ascii_lowercase()
            || byte.is_ascii_digit()
            || matches!(byte, b'.' | b'+' | b'_' | b'-')
    })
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
        validate_handler_directive(&handler.directive, plugin_id, origin)?;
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

/// Validates `config_section` bounds, suffix syntax, uniqueness, and optional descriptions.
fn validate_config_sections(sections: &[ConfigSectionSpec]) -> Result<(), PluginError> {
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
    if text.chars().count() > max_scalars {
        return Err(PluginError::ManifestLimitExceeded { limit: max_scalars });
    }
    Ok(())
}

/// Validates declared `entity_handler` entries for bounds, `ui` prerequisite, namespace, and uniqueness.
fn validate_entity_handlers(
    handlers: &[EntityHandlerSpec],
    plugin_id: &str,
    origin: PluginOrigin,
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
        validate_handler_directive(&handler.directive, plugin_id, origin)?;
        if !is_valid_custom_element_tag(&handler.tag_name)
            || !seen_directives.insert(handler.directive.as_str())
        {
            return Err(PluginError::ManifestInvalidValue { line: 1 });
        }
    }
    Ok(())
}

/// Validates declared `file_handler` entries against bounds, non-`.nom` extensions, and MIME types.
fn validate_file_handlers(handlers: &[FileHandlerSpec]) -> Result<(), PluginError> {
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
    }
    Ok(())
}

/// Validates a handler directive name and External `<plugin_id>_` namespace ownership (`STRAT-PLUGIN-005`).
fn validate_handler_directive(
    directive: &str,
    plugin_id: &str,
    origin: PluginOrigin,
) -> Result<(), PluginError> {
    if is_reserved_handler_directive(directive) || !is_valid_lowercase_identifier(directive) {
        return Err(PluginError::ManifestInvalidValue { line: 1 });
    }
    if origin == PluginOrigin::External {
        let Some(rest) = directive
            .strip_prefix(plugin_id)
            .and_then(|after_id| after_id.strip_prefix('_'))
        else {
            return Err(PluginError::InvalidDirectiveNamespace);
        };
        if !rest.as_bytes().first().is_some_and(u8::is_ascii_lowercase) {
            return Err(PluginError::InvalidDirectiveNamespace);
        }
    }
    Ok(())
}

/// Validates normalized dot-prefixed non-`.nom` extensions inside one [`FileHandlerSpec`].
fn validate_handler_extensions(extensions: &[String]) -> Result<(), PluginError> {
    let mut seen = HashSet::with_capacity(extensions.len());
    for extension in extensions {
        let Some(stripped) = extension.strip_prefix('.') else {
            return Err(PluginError::ManifestInvalidValue { line: 1 });
        };
        if !is_valid_extension_body(stripped) || !seen.insert(extension.as_str()) {
            return Err(PluginError::ManifestInvalidValue { line: 1 });
        }
    }
    Ok(())
}

/// Validates MIME type syntax and uniqueness inside one [`FileHandlerSpec`].
fn validate_handler_mime_types(mime_types: &[String]) -> Result<(), PluginError> {
    let mut seen = HashSet::with_capacity(mime_types.len());
    for mime_type in mime_types {
        let normalized = normalize_mime_type(mime_type, 1)?;
        if !seen.insert(normalized) {
            return Err(PluginError::ManifestInvalidValue { line: 1 });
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
    let entry = validate_manifest_runtime_path_str(&spec.entry)?;
    if !(has_non_empty_extension(entry, ".js") || has_non_empty_extension(entry, ".mjs")) {
        return Err(PluginError::InvalidRelativePath);
    }
    if let Some(styles) = &spec.styles {
        let normalized_styles = validate_manifest_runtime_path_str(styles)?;
        if !has_non_empty_extension(normalized_styles, ".css") {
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
    let normalized = validate_manifest_runtime_path_str(&spec.path)?;
    if !has_non_empty_extension(normalized, ".wasm") {
        return Err(PluginError::InvalidRelativePath);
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
    let mut seen_hooks = HashSet::with_capacity(spec.hooks.len());
    for hook in &spec.hooks {
        if !seen_hooks.insert(*hook) {
            return Err(PluginError::ManifestInvalidValue { line: 1 });
        }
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
    let mut seen = HashSet::with_capacity(permissions.len());
    for permission in permissions {
        if !seen.insert(*permission) {
            return Err(PluginError::ManifestInvalidValue { line: 1 });
        }
    }
    Ok(())
}

/// Validates one slash-separated path segment inside a plugin root directory.
fn validate_plugin_path_segment(segment: &str) -> Result<(), PluginError> {
    if segment.is_empty() || segment == "." || segment == ".." || segment.starts_with('.') {
        return Err(PluginError::InvalidRelativePath);
    }
    if segment.chars().any(is_forbidden_control_or_bidi) {
        return Err(PluginError::InvalidRelativePath);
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
        let normalized = validate_manifest_runtime_path_str(&ruleset_spec.path)?;
        if !has_non_empty_extension(normalized, ".nom")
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
            || !is_valid_lowercase_identifier(target)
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
    Ok(())
}

/// Validates declared UI slot identifiers, titles, optional icons/tag names, bounds, and uniqueness.
fn validate_ui_slots(ui_slots: &[UiSlotSpec]) -> Result<(), PluginError> {
    if ui_slots.len() > MAX_MANIFEST_UI_SLOTS {
        return Err(PluginError::ManifestLimitExceeded {
            limit: MAX_MANIFEST_UI_SLOTS,
        });
    }
    let mut seen_ids = HashSet::with_capacity(ui_slots.len());
    for slot in ui_slots {
        validate_single_ui_slot(slot, &mut seen_ids)?;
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
        let normalized_source = validate_manifest_runtime_path_str(&seed_spec.source)?;
        if !has_non_empty_extension(normalized_source, ".nom")
            || normalized_source.eq_ignore_ascii_case(PLUGIN_MANIFEST_FILE_NAME)
        {
            return Err(PluginError::InvalidRelativePath);
        }
        if !seen_sources.insert(normalized_source) {
            return Err(PluginError::ManifestInvalidValue { line: 1 });
        }
        let normalized_target = validate_vault_seed_target_path_str(&seed_spec.target)?;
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
    fn has_non_empty_extension_handles_multibyte_utf8_without_panicking() {
        for non_nom in [
            "café.md",
            "Prüfung.md",
            "café.txt",
            "日本語.md",
            "café.nomp",
        ] {
            assert!(
                !has_non_empty_extension(non_nom, ".nom"),
                "expected false for `{non_nom}`"
            );
        }
        assert!(has_non_empty_extension("café.nom", ".nom"));
        assert!(has_non_empty_extension("dir/Prüfung.NOM", ".nom"));
        assert!(has_non_empty_extension("ui/café.js", ".js"));
        assert!(!has_non_empty_extension(".nom", ".nom"));
    }
}
