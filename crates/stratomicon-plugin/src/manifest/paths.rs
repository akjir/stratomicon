// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Relative path containment, dev-tree exclusion, extension, and vault-seed path validation
//! helpers shared across `plugin.nom` manifests, packages, and asset serving.

use stratomicon_library::{
    extract_relative_file_name, has_unsafe_relative_path_pattern, is_valid_folder_name,
    is_valid_relative_path_segment, split_file_name_stem_extension,
    PLUGIN_PACKAGE_EXCLUDED_TOP_DIRS,
};

use crate::error::PluginError;
use crate::manifest::types::MAX_PLUGIN_ASSET_PATH_BYTES;

/// Maximum permitted ASCII byte length of a non-`.nom` extension body after `.`
/// (`STRAT-PLUGIN-005`, `STRAT-CONFIG-008`).
pub(crate) const MAX_EXTENSION_BODY_BYTES: usize = 32;

/// Validates a strict relative path inside a plugin package (`STRAT-PLUGIN-007`).
///
/// Rejects empty strings, leading/trailing whitespace, per-segment whitespace, leading `/`, `./`,
/// or `\`, trailing `/`, trailing dots, backslashes, colons, `.` / `..` / hidden dot-segments,
/// Windows reserved DOS device names, Windows-forbidden filename characters, NUL/control/BiDi
/// scalars, and paths longer than `MAX_PLUGIN_ASSET_PATH_BYTES` (`256` bytes).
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

/// Returns true when `path` ends with `extension` (ASCII case-insensitive) and has a non-empty stem.
#[must_use]
pub(crate) fn has_non_empty_extension(path: &str, extension: &str) -> bool {
    let file_name = extract_relative_file_name(path);
    let (_, actual_extension) = split_file_name_stem_extension(file_name);
    !actual_extension.is_empty() && actual_extension.eq_ignore_ascii_case(extension)
}

/// Returns true when `relative_path` targets an excluded top-level dev directory or `.nomp` file.
#[must_use]
pub(crate) fn is_excluded_runtime_relative_path(relative_path: &str) -> bool {
    let top_segment = relative_path.split('/').next().unwrap_or("");
    is_excluded_top_dir(top_segment) || has_non_empty_extension(relative_path, ".nomp")
}

/// Returns true when `segment` matches an excluded top-level development directory (ASCII case-insensitive).
#[must_use]
pub(crate) fn is_excluded_top_dir(segment: &str) -> bool {
    PLUGIN_PACKAGE_EXCLUDED_TOP_DIRS
        .iter()
        .any(|dir| segment.eq_ignore_ascii_case(dir))
}

/// Returns true when the body after `.` is a valid non-`.nom` file extension token.
#[must_use]
pub(crate) fn is_valid_extension_body(stripped: &str) -> bool {
    !stripped.is_empty()
        && stripped.len() <= MAX_EXTENSION_BODY_BYTES
        && !stripped.eq_ignore_ascii_case("nom")
        && stripped
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-' | b'+'))
}

/// Validates a manifest runtime path without allocating when callers only need a borrowed slice.
pub(crate) fn validate_manifest_runtime_path_str(raw_path: &str) -> Result<&str, PluginError> {
    let validated = validate_plugin_relative_path(raw_path)?;
    let top_segment = validated.split('/').next().unwrap_or("");
    if is_excluded_top_dir(top_segment) {
        return Err(PluginError::InvalidRelativePath);
    }
    Ok(validated)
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

/// Validates a runtime plugin asset path, rejecting traversal, hidden segments, excluded dev trees,
/// and nested `.nomp` archives.
pub(crate) fn validate_runtime_asset_path_str(raw_path: &str) -> Result<&str, PluginError> {
    let validated = validate_plugin_relative_path(raw_path)?;
    if is_excluded_runtime_relative_path(validated) {
        return Err(PluginError::InvalidRelativePath);
    }
    Ok(validated)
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

/// Validates one slash-separated path segment inside a plugin root directory.
fn validate_plugin_path_segment(segment: &str) -> Result<(), PluginError> {
    if !is_valid_relative_path_segment(segment) {
        return Err(PluginError::InvalidRelativePath);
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

    #[test]
    fn runtime_asset_path_validator_blocks_excluded_dev_dirs_and_nomp_archives() {
        assert_eq!(
            validate_runtime_asset_path_str("ui/view.js").expect("normal UI script"),
            "ui/view.js"
        );
        for excluded in [
            "node_modules/pkg/index.js",
            "Node_Modules/a.js",
            "target/out.bin",
            "TARGET/out.bin",
            "tests/case.nom",
            "Tests/fixture.txt",
            "wasm/src/lib.rs",
            "WASM/src/lib.rs",
            "wasm",
            "WASM",
            "nested/inner.nomp",
            "nested/inner.nomp.",
            "archive.NOMP",
            "wasm./evil.js",
            "wasm /evil.wasm",
        ] {
            assert!(
                matches!(
                    validate_runtime_asset_path_str(excluded),
                    Err(PluginError::InvalidRelativePath)
                ),
                "expected InvalidRelativePath for `{excluded}`"
            );
        }

        for manifest_excluded in [
            "WASM/src/lib.rs",
            "Tests/fixture.txt",
            "Node_Modules/a.js",
            "TARGET/out.bin",
        ] {
            assert!(
                matches!(
                    validate_manifest_runtime_path_str(manifest_excluded),
                    Err(PluginError::InvalidRelativePath)
                ),
                "manifest path must reject mixed-case excluded dev dir `{manifest_excluded}`"
            );
        }
    }
}
