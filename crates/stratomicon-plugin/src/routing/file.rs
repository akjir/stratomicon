// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Deterministic file-handler matching, extension collection, and precedence resolution for plugins.
//!
//! # File Handler Precedence Rule
//!
//! When multiple active plugins match a vault file (by lowercase extension or MIME type),
//! handlers rank deterministically by:
//! 1. Highest numeric `priority` declared in `file_handler`.
//! 2. `PluginOrigin::Core` over `PluginOrigin::External` on equal priority (prevents silent
//!    hijacking of core handlers by untrusted external plugins).
//! 3. Lexicographically smallest `plugin_id` as the final deterministic tie-breaker.

use std::cmp::Ordering;
use std::collections::BTreeSet;

use serde::{Deserialize, Serialize};
use stratomicon_library::{is_valid_identifier, split_file_name_stem_extension};

use crate::manifest::paths::{self, MAX_EXTENSION_BODY_BYTES};
use crate::manifest::types::{FileHandlerSpec, PluginManifest, PluginOrigin, UiRegion};

/// Active plugin file-handler candidate matching a specific file extension.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileHandlerCandidate {
    /// Winning file handler specification declared by this plugin for the extension.
    pub handler: FileHandlerSpec,
    /// Provenance of the owning plugin (`core` or `external`).
    pub origin: PluginOrigin,
    /// Stable lowercase identifier of the owning plugin.
    pub plugin_id: String,
    /// Human-readable display name from `plugin.nom`.
    pub plugin_name: String,
}

/// Deterministic match produced by `PluginRegistry::resolve_file_handler`.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ResolvedFileHandler {
    /// Winning file handler specification.
    pub handler: FileHandlerSpec,
    /// True when the owning plugin manifest declares a WASM module.
    pub has_wasm: bool,
    /// Provenance of the owning plugin.
    pub origin: PluginOrigin,
    /// Stable identifier of the owning plugin.
    pub plugin_id: String,
    /// Optional normalized relative UI script path.
    pub ui_entry: Option<String>,
    /// Optional normalized relative UI stylesheet path.
    pub ui_styles: Option<String>,
    /// Optional custom HTML element tag name.
    pub ui_tag_name: Option<String>,
    /// True when WASM is currently allowed and available for this plugin.
    pub wasm_enabled: bool,
}

/// Borrowed matching `(handler, origin, plugin_id)` reference used during deterministic precedence ranking.
#[derive(Clone, Copy)]
pub(crate) struct HandlerMatchRef<'a> {
    /// Matched file handler specification.
    pub handler: &'a FileHandlerSpec,
    /// Provenance of the owning plugin (`core` or `external`).
    pub origin: PluginOrigin,
    /// Stable lowercase identifier of the owning plugin.
    pub plugin_id: &'a str,
}

/// Converts a dot-prefixed or bare extension (such as `".PDF"` or `"pdf"`) into its canonical
/// lowercase `config.nom` key (`"pdf"`), rejecting `.nom`, invalid identifiers, and extensions
/// longer than `32` bytes (`STRAT-CONFIG-008`).
#[must_use]
pub fn extension_to_config_key(extension: &str) -> Option<String> {
    let trimmed = extension.trim();
    let stripped = trimmed.strip_prefix('.').unwrap_or(trimmed);
    if stripped.is_empty() || stripped.len() > MAX_EXTENSION_BODY_BYTES {
        return None;
    }
    let lowered = stripped.to_ascii_lowercase();
    if lowered == "nom" || !is_valid_identifier(&lowered) {
        return None;
    }
    Some(lowered)
}

/// Extracts the normalized lowercase dot-prefixed extension of `relative_path`, if present.
#[must_use]
pub fn extract_lowercase_extension(relative_path: &str) -> Option<String> {
    let file_name = relative_path.rsplit(['/', '\\']).next()?;
    let (_, extension) = split_file_name_stem_extension(file_name);
    if extension.is_empty() {
        None
    } else {
        Some(extension.to_ascii_lowercase())
    }
}

/// Returns true when `relative_path` ends with `.nom` (ASCII case-insensitive) and has a stem.
#[must_use]
pub fn has_nom_extension(relative_path: &str) -> bool {
    let Some(file_name) = relative_path.rsplit(['/', '\\']).next() else {
        return false;
    };
    let (_, extension) = split_file_name_stem_extension(file_name);
    extension.eq_ignore_ascii_case(".nom")
}

/// Normalizes a dot-prefixed or bare extension into canonical lowercase `".pdf"`, rejecting `.nom`,
/// path separators, empty strings, and invalid manifest extension syntax.
#[must_use]
pub fn normalize_handled_extension(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    let stripped = trimmed.strip_prefix('.').unwrap_or(trimmed);
    if !paths::is_valid_extension_body(stripped) {
        return None;
    }
    let mut normalized = String::with_capacity(stripped.len().saturating_add(1));
    normalized.push('.');
    normalized.push_str(&stripped.to_ascii_lowercase());
    Some(normalized)
}

/// Builds a [`ResolvedFileHandler`] from an already-selected active plugin manifest and handler.
#[must_use]
pub(crate) fn build_resolved_file_handler(
    manifest: &PluginManifest,
    origin: PluginOrigin,
    handler: &FileHandlerSpec,
    wasm_enabled: bool,
) -> ResolvedFileHandler {
    let slot = handler.window_slot.as_deref().and_then(|slot_id| {
        manifest
            .ui_slots
            .iter()
            .find(|candidate| candidate.region == UiRegion::Window && candidate.id == slot_id)
    });
    let ui_entry = slot
        .and_then(|candidate| candidate.entry.as_ref())
        .or_else(|| manifest.ui.as_ref().map(|ui| &ui.entry))
        .cloned();
    let ui_styles = slot
        .and_then(|candidate| candidate.styles.as_ref())
        .or_else(|| manifest.ui.as_ref().and_then(|ui| ui.styles.as_ref()))
        .cloned();
    let ui_tag_name = slot
        .and_then(|candidate| candidate.tag_name.as_ref())
        .or_else(|| manifest.ui.as_ref().and_then(|ui| ui.tag_name.as_ref()))
        .cloned();
    ResolvedFileHandler {
        handler: handler.clone(),
        has_wasm: manifest.wasm.is_some(),
        origin,
        plugin_id: manifest.id.clone(),
        ui_entry,
        ui_styles,
        ui_tag_name,
        wasm_enabled,
    }
}

/// Collects normalized non-`.nom` extensions declared in `handlers` into `extensions`.
pub(crate) fn collect_plugin_handler_extensions(
    handlers: &[FileHandlerSpec],
    normalize_extension: fn(&str) -> Option<String>,
    extensions: &mut BTreeSet<String>,
) {
    for handler in handlers {
        insert_normalized_handler_extensions(&handler.extensions, normalize_extension, extensions);
    }
}

/// Orders two [`FileHandlerCandidate`] values by deterministic file-handler precedence.
#[must_use]
pub(crate) fn compare_candidate_precedence(
    left: &FileHandlerCandidate,
    right: &FileHandlerCandidate,
) -> Ordering {
    compare_handler_precedence(
        HandlerMatchRef {
            handler: &left.handler,
            origin: left.origin,
            plugin_id: &left.plugin_id,
        },
        HandlerMatchRef {
            handler: &right.handler,
            origin: right.origin,
            plugin_id: &right.plugin_id,
        },
    )
}

/// Selects the highest-priority handler within `handlers` matching `extension` or `mime_type`.
#[must_use]
pub(crate) fn find_best_handler<'a>(
    handlers: &'a [FileHandlerSpec],
    extension: Option<&str>,
    mime_type: Option<&str>,
) -> Option<&'a FileHandlerSpec> {
    let mut best: Option<&'a FileHandlerSpec> = None;
    for handler in handlers {
        if !handler_matches(handler, extension, mime_type) {
            continue;
        }
        let should_replace = match best {
            None => true,
            Some(current) => handler.priority > current.priority,
        };
        if should_replace {
            best = Some(handler);
        }
    }
    best
}

/// Returns true when `candidate` outranks `current` under deterministic file-handler precedence.
#[must_use]
pub(crate) fn is_higher_precedence(
    candidate: HandlerMatchRef<'_>,
    current: HandlerMatchRef<'_>,
) -> bool {
    compare_handler_precedence(candidate, current) == Ordering::Less
}

/// Normalizes an optional MIME type string by stripping optional RFC 9110 `; ...` parameters,
/// trimming whitespace, and lowercasing ASCII.
#[must_use]
pub(crate) fn normalize_mime_type(mime_type: Option<&str>) -> Option<String> {
    mime_type
        .map(|value| {
            let essence = value.split_once(';').map_or(value, |(head, _)| head);
            essence.trim().to_ascii_lowercase()
        })
        .filter(|value| !value.is_empty())
}

/// Orders two matching handler references so the higher-precedence candidate comes first:
/// highest priority, then `Core` over `External`, then lexicographically smallest `plugin_id`.
fn compare_handler_precedence(left: HandlerMatchRef<'_>, right: HandlerMatchRef<'_>) -> Ordering {
    right
        .handler
        .priority
        .cmp(&left.handler.priority)
        .then_with(|| {
            let left_rank = u8::from(left.origin == PluginOrigin::Core);
            let right_rank = u8::from(right.origin == PluginOrigin::Core);
            right_rank.cmp(&left_rank)
        })
        .then_with(|| left.plugin_id.cmp(right.plugin_id))
}

/// Returns true when `handler` matches either the normalized extension or MIME type.
fn handler_matches(
    handler: &FileHandlerSpec,
    extension: Option<&str>,
    mime_type: Option<&str>,
) -> bool {
    let extension_matched = extension.is_some_and(|target_extension| {
        handler
            .extensions
            .iter()
            .any(|candidate| candidate == target_extension)
    });
    let mime_matched = mime_type.is_some_and(|target_mime| {
        handler
            .mime_types
            .iter()
            .any(|candidate| candidate == target_mime)
    });
    extension_matched || mime_matched
}

/// Inserts normalized non-`.nom` extensions from one handler spec into `extensions`.
fn insert_normalized_handler_extensions(
    raw_extensions: &[String],
    normalize_extension: fn(&str) -> Option<String>,
    extensions: &mut BTreeSet<String>,
) {
    for raw_extension in raw_extensions {
        if let Some(normalized) = normalize_extension(raw_extension) {
            extensions.insert(normalized);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn has_nom_extension_handles_multibyte_utf8_without_panicking() {
        for non_nom in [
            "",
            ".nom",
            "café.md",
            "Prüfung.md",
            "café.txt",
            "日本語.md",
            "café.nomp",
            "é.md",
        ] {
            assert!(
                !has_nom_extension(non_nom),
                "expected has_nom_extension false for `{non_nom}`"
            );
        }

        for valid_nom in ["café.nom", "folder/Prüfung.NOM", "日本語.nom"] {
            assert!(
                has_nom_extension(valid_nom),
                "expected has_nom_extension true for `{valid_nom}`"
            );
        }
    }
}
