// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Host-parity plugin directory validation (`strat-plugin check`).

use std::collections::BTreeSet;
use std::fs;
use std::path::Path;

use serde::Serialize;
use stratomicon_library::{parse_nom_base_str, FileNode};
use stratomicon_plugin::{
    compute_plugin_package_sha256_with_options, parse_declarative_view, parse_plugin_manifest,
    PackOptions, PluginManifest, PluginOrigin, MAX_MANIFEST_BYTES, MAX_RULESET_FILE_BYTES,
    MAX_VIEW_FILE_BYTES, PLUGIN_MANIFEST_FILE_NAME,
};
use stratomicon_ruleset::{check_ruleset, compile, RulesetInput, RulesetOrigin};

use crate::js_css_lint::{self, is_symlink_or_reparse, LintDiagnostic};

/// Maximum CSS file size read during static linting (4 MiB).
const MAX_CSS_FILE_BYTES: usize = 4 * 1024 * 1024;

/// Structured error or warning entry emitted by [`check_plugin_directory`].
#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CheckDiagnostic {
    /// Stable machine-readable diagnostic identifier.
    pub code: String,
    /// Optional 1-based physical line number.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub line: Option<usize>,
    /// Concise Sentence-case human-readable explanation.
    pub message: String,
    /// Optional normalized plugin-relative file path.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub path: Option<String>,
}

/// Complete structured report produced by `strat-plugin check`.
#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CheckReport {
    /// Blocking validation errors (`ok` is `true` iff empty).
    pub errors: Vec<CheckDiagnostic>,
    /// Count of verified runtime files scanned in the plugin package.
    pub file_count: usize,
    /// True iff all host-parity checks passed with zero errors.
    pub ok: bool,
    /// Canonical `stratomicon-plugin-sha256-v1` lowercase hexadecimal digest when scan succeeded.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub package_sha256: Option<String>,
    /// Validated `plugin.nom` identifier when manifest parsed.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub plugin_id: Option<String>,
    /// Validated `plugin.nom` `SemVer` 2.0.0 version when manifest parsed.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub plugin_version: Option<String>,
    /// Advisory non-blocking warnings.
    pub warnings: Vec<CheckDiagnostic>,
}

/// Runs all eight host-parity validation stages over `plugin_dir`.
#[must_use]
pub fn check_plugin_directory(plugin_dir: &Path, options: PackOptions) -> CheckReport {
    let mut errors: Vec<CheckDiagnostic> = Vec::new();
    let mut warnings: Vec<CheckDiagnostic> = Vec::new();

    // Stage 1a: Parse and validate plugin.nom (`plugin_spec 0.5.0`).
    let manifest = match read_manifest_from_dir(plugin_dir) {
        Ok(manifest) => manifest,
        Err(diagnostic) => {
            errors.push(diagnostic);
            return CheckReport {
                errors,
                file_count: 0,
                ok: false,
                package_sha256: None,
                plugin_id: None,
                plugin_version: None,
                warnings,
            };
        }
    };

    let plugin_id = manifest.id.clone();
    let plugin_version = manifest.version.clone();

    // Stage 1b: Scan canonical runtime files, bounds (512 / 32 MiB / 64 MiB), zero symlinks, digest.
    let (package_sha256, runtime_files) =
        match compute_plugin_package_sha256_with_options(plugin_dir, options) {
            Ok((digest, files)) => (Some(digest), files),
            Err(error) => {
                errors.push(CheckDiagnostic {
                    code: error.code().to_owned(),
                    line: error.line(),
                    message: error.to_string(),
                    path: None,
                });
                (None, Vec::new())
            }
        };

    // Stage 2: Compile every declared ruleset_file with host-parity namespace enforcement.
    validate_declared_rulesets(plugin_dir, &manifest, &mut errors);

    // Stage 3: Parse and validate every declared view_file.
    validate_declared_views(plugin_dir, &manifest, &mut errors);

    // Stage 4: Verify every declared UI, slot, seed, and WASM asset exists as a regular file.
    verify_declared_assets_exist(plugin_dir, &manifest, &mut errors);

    // Stage 5: Verify vendor/THIRD_PARTY_NOTICES.json SHA-256 digests and SPDX licenses.
    for diag in js_css_lint::verify_vendor_directory(plugin_dir, &runtime_files) {
        errors.push(from_lint_diagnostic(diag));
    }

    // Stage 6: Static CSS lint on non-vendor .css files.
    lint_runtime_css_files(plugin_dir, &runtime_files, &mut errors);

    // Stage 7: Static ES-module JS lint (sinks, relative imports, cycle DFS).
    let js_files: Vec<String> = runtime_files
        .iter()
        .filter(|path| {
            !path.starts_with("vendor/")
                && (has_suffix_ignore_ascii_case(path, ".js")
                    || has_suffix_ignore_ascii_case(path, ".mjs"))
        })
        .cloned()
        .collect();
    let js_outcome = js_css_lint::lint_js_files(plugin_dir, &js_files);
    for diag in js_outcome.errors {
        errors.push(from_lint_diagnostic(diag));
    }
    for diag in js_outcome.warnings {
        warnings.push(from_lint_diagnostic(diag));
    }

    // Stage 8: Repository hygiene lint (CRLF, UTF-8, EOF newlines, trailing spaces,
    // committed .nomp, stray config.nom, and unsafe DOM assertions in tests/).
    for diag in js_css_lint::lint_plugin_hygiene(plugin_dir) {
        errors.push(from_lint_diagnostic(diag));
    }

    let ok = errors.is_empty();
    CheckReport {
        errors,
        file_count: runtime_files.len(),
        ok,
        package_sha256,
        plugin_id: Some(plugin_id),
        plugin_version: Some(plugin_version),
        warnings,
    }
}

/// Checks whether a single declared relative asset path exists as a regular non-symlink file.
fn check_required_regular_file(
    plugin_dir: &Path,
    relative_path: &str,
    code: &str,
    label: &str,
    errors: &mut Vec<CheckDiagnostic>,
) {
    let target = plugin_dir.join(relative_path);
    let ok = fs::symlink_metadata(&target)
        .is_ok_and(|meta| !is_symlink_or_reparse(&meta) && meta.is_file());
    if !ok {
        errors.push(CheckDiagnostic {
            code: code.to_owned(),
            line: None,
            message: format!(
                "Declared {label} `{relative_path}` does not exist as a regular file."
            ),
            path: Some(relative_path.to_owned()),
        });
    }
}

/// Determines the host-verified `(RulesetOrigin, verified_namespace)` tuple for `manifest`.
pub(crate) fn expected_ruleset_origin_and_namespace(
    manifest: &PluginManifest,
) -> (RulesetOrigin, &str) {
    if manifest.origin == PluginOrigin::Core && manifest.required {
        (RulesetOrigin::Core, "core")
    } else {
        (RulesetOrigin::External, manifest.id.as_str())
    }
}

/// Converts a [`LintDiagnostic`] into a serializable [`CheckDiagnostic`].
fn from_lint_diagnostic(diagnostic: LintDiagnostic) -> CheckDiagnostic {
    CheckDiagnostic {
        code: diagnostic.code.to_owned(),
        line: diagnostic.line,
        message: diagnostic.message,
        path: Some(diagnostic.path),
    }
}

/// Returns true when `path` ends with ASCII `suffix` (case-insensitive).
fn has_suffix_ignore_ascii_case(path: &str, suffix: &str) -> bool {
    path.len() >= suffix.len()
        && path
            .get(path.len() - suffix.len()..)
            .is_some_and(|tail| tail.eq_ignore_ascii_case(suffix))
}

/// Runs static CSS linting across all non-vendor `.css` files in `runtime_files`.
fn lint_runtime_css_files(
    plugin_dir: &Path,
    runtime_files: &[String],
    errors: &mut Vec<CheckDiagnostic>,
) {
    for relative_path in runtime_files {
        if relative_path.starts_with("vendor/")
            || !has_suffix_ignore_ascii_case(relative_path, ".css")
        {
            continue;
        }
        let target = plugin_dir.join(relative_path);
        match read_bounded_utf8(&target, MAX_CSS_FILE_BYTES) {
            Ok(source) => {
                for diag in js_css_lint::lint_css_source(relative_path, &source) {
                    errors.push(from_lint_diagnostic(diag));
                }
            }
            Err(reason) => {
                errors.push(CheckDiagnostic {
                    code: "css_unreadable_file".to_owned(),
                    line: None,
                    message: reason,
                    path: Some(relative_path.clone()),
                });
            }
        }
    }
}

/// Reads at most `max_bytes` from a verified non-symlink regular file as UTF-8.
pub(crate) fn read_bounded_utf8(path: &Path, max_bytes: usize) -> Result<String, String> {
    let bytes = js_css_lint::read_bounded_regular_bytes(path, max_bytes)?;
    String::from_utf8(bytes).map_err(|_| "File must be valid UTF-8.".to_owned())
}

/// Reads, parses, and validates root `plugin.nom` inside `plugin_dir`.
fn read_manifest_from_dir(plugin_dir: &Path) -> Result<PluginManifest, CheckDiagnostic> {
    let manifest_path = plugin_dir.join(PLUGIN_MANIFEST_FILE_NAME);
    let source = read_bounded_utf8(&manifest_path, MAX_MANIFEST_BYTES).map_err(|reason| {
        CheckDiagnostic {
            code: "missing_or_unreadable_manifest".to_owned(),
            line: None,
            message: format!("Cannot read `{PLUGIN_MANIFEST_FILE_NAME}`: {reason}"),
            path: Some(PLUGIN_MANIFEST_FILE_NAME.to_owned()),
        }
    })?;
    let manifest = parse_plugin_manifest(&source).map_err(|error| CheckDiagnostic {
        code: error.code().to_owned(),
        line: error.line(),
        message: error.to_string(),
        path: Some(PLUGIN_MANIFEST_FILE_NAME.to_owned()),
    })?;
    manifest.validate().map_err(|error| CheckDiagnostic {
        code: error.code().to_owned(),
        line: error.line(),
        message: error.to_string(),
        path: Some(PLUGIN_MANIFEST_FILE_NAME.to_owned()),
    })?;
    Ok(manifest)
}

/// Validates every declared `ruleset_file` individually and compiles all rulesets together.
fn validate_declared_rulesets(
    plugin_dir: &Path,
    manifest: &PluginManifest,
    errors: &mut Vec<CheckDiagnostic>,
) {
    if manifest.rulesets.is_empty() {
        return;
    }
    let (origin, namespace) = expected_ruleset_origin_and_namespace(manifest);
    let mut parsed_nodes: Vec<(String, FileNode)> = Vec::with_capacity(manifest.rulesets.len());
    let mut all_individual_valid = true;

    for decl in &manifest.rulesets {
        let target = plugin_dir.join(&decl.path);
        let source = match read_bounded_utf8(&target, MAX_RULESET_FILE_BYTES) {
            Ok(text) => text,
            Err(reason) => {
                all_individual_valid = false;
                errors.push(CheckDiagnostic {
                    code: "plugin_ruleset_not_found".to_owned(),
                    line: None,
                    message: reason,
                    path: Some(decl.path.clone()),
                });
                continue;
            }
        };
        let node = match parse_nom_base_str(&source) {
            Ok(file_node) => file_node,
            Err(nom_err) => {
                all_individual_valid = false;
                errors.push(CheckDiagnostic {
                    code: "ruleset_nom_base_error".to_owned(),
                    line: Some(nom_err.line),
                    message: nom_err.to_string(),
                    path: Some(decl.path.clone()),
                });
                continue;
            }
        };
        if let Err(compile_errors) = check_ruleset(&node, Some((origin, namespace))) {
            all_individual_valid = false;
            for compile_err in compile_errors {
                errors.push(CheckDiagnostic {
                    code: compile_err.code.as_str().to_owned(),
                    line: Some(compile_err.line),
                    message: compile_err.message,
                    path: Some(decl.path.clone()),
                });
            }
            continue;
        }
        parsed_nodes.push((decl.path.clone(), node));
    }

    if all_individual_valid && !parsed_nodes.is_empty() {
        let inputs: Vec<RulesetInput<'_>> = parsed_nodes
            .iter()
            .map(|(_, file_node)| RulesetInput {
                file_node,
                origin,
                verified_namespace: namespace,
            })
            .collect();
        if let Err(compile_err) = compile(&inputs) {
            errors.push(CheckDiagnostic {
                code: compile_err.code.as_str().to_owned(),
                line: Some(compile_err.line),
                message: compile_err.message,
                path: None,
            });
        }
    }
}

/// Validates every declared `view_file` via `parse_declarative_view` and checks unique view IDs.
fn validate_declared_views(
    plugin_dir: &Path,
    manifest: &PluginManifest,
    errors: &mut Vec<CheckDiagnostic>,
) {
    let mut seen_view_ids: BTreeSet<String> = BTreeSet::new();
    for decl in &manifest.views {
        let target = plugin_dir.join(&decl.path);
        let source = match read_bounded_utf8(&target, MAX_VIEW_FILE_BYTES) {
            Ok(text) => text,
            Err(reason) => {
                errors.push(CheckDiagnostic {
                    code: "plugin_view_not_found".to_owned(),
                    line: None,
                    message: reason,
                    path: Some(decl.path.clone()),
                });
                continue;
            }
        };
        match parse_declarative_view(&source) {
            Ok(view_spec) => {
                if !seen_view_ids.insert(view_spec.id.clone()) {
                    errors.push(build_duplicate_view_id_diagnostic(
                        &view_spec.id,
                        &decl.path,
                    ));
                }
            }
            Err(view_err) => {
                errors.push(CheckDiagnostic {
                    code: view_err.code().to_owned(),
                    line: view_err.line(),
                    message: view_err.to_string(),
                    path: Some(decl.path.clone()),
                });
            }
        }
    }
}

/// Builds a duplicate declarative view ID diagnostic outside loop formatting.
fn build_duplicate_view_id_diagnostic(view_id: &str, path: &str) -> CheckDiagnostic {
    CheckDiagnostic {
        code: "duplicate_view_id".to_owned(),
        line: None,
        message: format!("Duplicate declarative view ID `{view_id}`."),
        path: Some(path.to_owned()),
    }
}

/// Verifies all manifest-declared UI, slot, seed, and WASM files exist on disk.
fn verify_declared_assets_exist(
    plugin_dir: &Path,
    manifest: &PluginManifest,
    errors: &mut Vec<CheckDiagnostic>,
) {
    if let Some(ui) = &manifest.ui {
        check_required_regular_file(
            plugin_dir,
            &ui.entry,
            "missing_ui_entry",
            "ui.entry",
            errors,
        );
        if let Some(styles) = &ui.styles {
            check_required_regular_file(
                plugin_dir,
                styles,
                "missing_ui_styles",
                "ui.styles",
                errors,
            );
        }
    }
    for slot in &manifest.ui_slots {
        if let Some(entry) = &slot.entry {
            check_required_regular_file(
                plugin_dir,
                entry,
                "missing_ui_slot_entry",
                "ui_slot.entry",
                errors,
            );
        }
        if let Some(styles) = &slot.styles {
            check_required_regular_file(
                plugin_dir,
                styles,
                "missing_ui_slot_styles",
                "ui_slot.styles",
                errors,
            );
        }
    }
    for seed in &manifest.vault_seeds {
        check_required_regular_file(
            plugin_dir,
            &seed.source,
            "plugin_seed_not_found",
            "vault_seed.source",
            errors,
        );
    }
    if let Some(wasm) = &manifest.wasm {
        check_required_regular_file(
            plugin_dir,
            &wasm.path,
            "wasm_artifact_missing",
            "wasm.path",
            errors,
        );
    }
}

#[cfg(all(test, unix))]
mod tests {
    use std::os::unix::fs::symlink;
    use std::process::Command;
    use std::sync::atomic::{AtomicU64, Ordering};

    use super::*;

    static CHECK_TEST_SEQ: AtomicU64 = AtomicU64::new(0);

    #[test]
    fn read_bounded_utf8_rejects_symlinks_and_fifos_without_blocking() {
        let seq = CHECK_TEST_SEQ.fetch_add(1, Ordering::Relaxed);
        let root = std::env::temp_dir().join(format!(
            "stratomicon-cli-check-safe-open-{}-{seq}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&root);
        fs::create_dir_all(&root).expect("mkdir temp root");

        let real_file = root.join("real.txt");
        fs::write(&real_file, "hello\n").expect("write real file");
        assert_eq!(
            read_bounded_utf8(&real_file, 64).expect("regular file must read"),
            "hello\n"
        );

        let link_file = root.join("link.txt");
        symlink(&real_file, &link_file).expect("create symlink");
        assert!(
            read_bounded_utf8(&link_file, 64).is_err(),
            "read_bounded_utf8 must reject symbolic links"
        );

        let fifo_path = root.join("pipe.fifo");
        let status = Command::new("mkfifo")
            .arg(&fifo_path)
            .status()
            .expect("mkfifo must succeed on Unix");
        assert!(status.success(), "mkfifo must create test FIFO");
        assert!(
            read_bounded_utf8(&fifo_path, 64).is_err(),
            "read_bounded_utf8 must reject FIFOs without blocking"
        );

        let _ = fs::remove_dir_all(&root);
    }
}
