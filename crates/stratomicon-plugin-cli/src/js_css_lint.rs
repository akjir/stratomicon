// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Static CSS, ES-module JavaScript, import-cycle, repository hygiene, and ADR-0001 `vendor/`
//! manifest verification linters for `strat-plugin check`.

use std::collections::{BTreeMap, BTreeSet};
use std::fs::{self, File};
use std::io::{ErrorKind, Read};
#[cfg(windows)]
use std::os::windows::fs::MetadataExt;
use std::path::{Path, PathBuf};

use serde_json::Value;
use stratomicon_library::{is_valid_sha256_hex, sha256_hex};
use stratomicon_plugin::validate_manifest_runtime_path;

/// Approved GPL-3.0-compatible SPDX licenses permitted inside plugin `vendor/` manifests (ADR-0001).
const APPROVED_VENDOR_SPDX_LICENSES: &[&str] = &[
    "0BSD",
    "Apache-2.0",
    "BSD-2-Clause",
    "BSD-3-Clause",
    "ISC",
    "MIT",
    "MPL-2.0",
];

/// Directory names skipped during Stage 8 repository hygiene traversal.
const HYGIENE_SKIP_DIRS: &[&str] = &[
    ".git",
    ".stratomicon",
    "build",
    "dist",
    "node_modules",
    "target",
    "vendor",
];

/// Text file suffixes validated for LF endings, UTF-8, EOF newline, and trailing whitespace.
const HYGIENE_TEXT_SUFFIXES: &[&str] = &[
    ".css", ".d.ts", ".html", ".js", ".json", ".md", ".mjs", ".nom", ".py", ".sh", ".yaml", ".yml",
];

/// Maximum byte lookahead when scanning a compound `html`/`:root` selector for retired attributes.
const MAX_CSS_SELECTOR_LOOKAHEAD_BYTES: usize = 256;

/// Maximum total directory entries inspected during Stage 8 repository hygiene traversal.
const MAX_HYGIENE_ENTRIES: usize = 8_192;

/// Maximum permitted `z-index` literal in plugin CSS before colliding with Shell overlays.
const MAX_PLUGIN_CSS_Z_INDEX: i64 = 1_200;

/// Maximum single CSS/JS/vendored file read size during static linting (4 MiB).
const MAX_STATIC_LINT_FILE_BYTES: usize = 4 * 1024 * 1024;

/// Maximum raw byte length of `vendor/THIRD_PARTY_NOTICES.json` (1 MiB).
const MAX_VENDOR_MANIFEST_BYTES: usize = 1024 * 1024;

/// `node:assert/strict` equality methods that must not receive raw DOM nodes directly.
const UNSAFE_ASSERT_METHODS: &[&[u8]] =
    &[b"deepEqual", b"deepStrictEqual", b"equal", b"strictEqual"];

/// Safe primitive-returning DOM methods permitted in `node:assert/strict` first arguments.
const UNSAFE_ASSERT_SAFE_METHODS: &[&[u8]] =
    &[b"contains", b"getAttribute", b"hasAttribute", b"matches"];

/// Safe primitive-returning DOM properties permitted in `node:assert/strict` first arguments.
const UNSAFE_ASSERT_SAFE_PROPS: &[&[u8]] = &[
    b"checked",
    b"className",
    b"dataset",
    b"disabled",
    b"hidden",
    b"id",
    b"innerText",
    b"length",
    b"nodeName",
    b"tagName",
    b"textContent",
    b"value",
];

/// Required manifest filename inside every plugin `vendor/` directory.
const VENDOR_MANIFEST_FILENAME: &str = "THIRD_PARTY_NOTICES.json";

/// Windows `FILE_ATTRIBUTE_REPARSE_POINT` bit identifying symlinks and directory junctions.
#[cfg(windows)]
const WINDOWS_REPARSE_POINT_ATTR: u32 = 0x0400;

/// One static CSS, JavaScript, or vendor verification diagnostic.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct LintDiagnostic {
    /// Stable machine-readable diagnostic code.
    pub code: &'static str,
    /// Optional 1-based physical line number inside `path`.
    pub line: Option<usize>,
    /// Concise Sentence-case human-readable explanation.
    pub message: String,
    /// Normalized plugin-relative file path.
    pub path: String,
}

/// Combined error and warning output returned by static JS linting.
#[derive(Clone, Debug, Default, Eq, PartialEq)]
pub struct LintOutcome {
    /// Blocking static lint errors.
    pub errors: Vec<LintDiagnostic>,
    /// Non-blocking static lint warnings.
    pub warnings: Vec<LintDiagnostic>,
}

/// Stateful single-pass scanner state for plugin CSS linting.
struct CssScanState<'a> {
    brace_depth: usize,
    current_property: String,
    errors: Vec<LintDiagnostic>,
    in_property_value: bool,
    line: usize,
    relative_path: &'a str,
}

impl<'a> CssScanState<'a> {
    /// Creates an initial CSS scan state for `relative_path`.
    const fn new(relative_path: &'a str) -> Self {
        Self {
            brace_depth: 0,
            current_property: String::new(),
            errors: Vec::new(),
            in_property_value: false,
            line: 1,
            relative_path,
        }
    }

    /// Records a CSS lint error at the current 1-based line number.
    fn push_error(&mut self, code: &'static str, message: impl Into<String>) {
        self.errors.push(LintDiagnostic {
            code,
            line: Some(self.line),
            message: message.into(),
            path: self.relative_path.to_owned(),
        });
    }
}

/// Masked views of a single ES-module JS file preserving exact newline positions.
struct MaskedJsSource {
    /// Comments AND string/template literals replaced with spaces (for forbidden-sink checks).
    code_only: String,
    /// Comments replaced with spaces while preserving string literals (for import extraction).
    comments_stripped: String,
}

/// Lints one plugin CSS stylesheet for hardcoded colors, `!important`, `z-index > 1200`, and
/// retired host `html[data-density]` / `:root[data-density]` selectors.
#[must_use]
pub fn lint_css_source(relative_path: &str, source: &str) -> Vec<LintDiagnostic> {
    let bytes = source.as_bytes();
    let len = bytes.len();
    let mut state = CssScanState::new(relative_path);
    let mut index: usize = 0;

    while index < len {
        let byte = bytes[index];
        if byte == b'\n' {
            state.line += 1;
            index += 1;
            continue;
        }
        if byte == b'/' && bytes.get(index + 1) == Some(&b'*') {
            index = skip_block_comment(bytes, index + 2, &mut state.line);
            continue;
        }
        if byte == b'"' || byte == b'\'' {
            index = skip_quoted_string(bytes, index, byte, &mut state.line);
            continue;
        }
        if byte == b'{' {
            state.brace_depth += 1;
            state.in_property_value = false;
            state.current_property.clear();
            index += 1;
            continue;
        }
        if byte == b'}' {
            state.brace_depth = state.brace_depth.saturating_sub(1);
            state.in_property_value = false;
            state.current_property.clear();
            index += 1;
            continue;
        }
        if byte == b';' {
            state.in_property_value = false;
            state.current_property.clear();
            index += 1;
            continue;
        }
        if matches!(byte, b'h' | b'H' | b':') {
            if let Some(prefix_len) = matches_removed_host_density_selector(bytes, index) {
                state.push_error(
                    "css_removed_host_density",
                    "Stratomicon uses a single fixed interface scale; removed host selector `html[data-density]` / `:root[data-density]` is never emitted.",
                );
                state.current_property.clear();
                index += prefix_len;
                continue;
            }
        }
        if byte == b':' && state.brace_depth > 0 && !state.in_property_value {
            state.in_property_value = true;
            index += 1;
            check_z_index_declaration(bytes, index, &mut state);
            continue;
        }
        if state.brace_depth > 0 && !state.in_property_value {
            if byte.is_ascii_alphanumeric() || byte == b'-' || byte == b'_' {
                state
                    .current_property
                    .push(char::from(byte.to_ascii_lowercase()));
            } else if !byte.is_ascii_whitespace() {
                state.current_property.clear();
            }
            index += 1;
            continue;
        }
        if byte == b'!' && matches_important_directive(bytes, index) {
            state.push_error(
                "css_forbidden_important",
                "Plugin CSS must not use `!important`.",
            );
            index += 1;
            continue;
        }
        if state.brace_depth > 0 && state.in_property_value {
            if byte == b'#' && matches_css_hex_color(bytes, index) {
                state.push_error(
                    "css_hardcoded_hex_color",
                    "Plugin CSS must use STRAT-UI Tier 2 custom properties instead of hardcoded `#hex` colors.",
                );
            } else if let Some(func_name) = matches_css_color_function(bytes, index) {
                state.push_error(
                    "css_hardcoded_color_function",
                    format_css_color_func_error(func_name),
                );
            }
        }
        index += 1;
    }

    state.errors
}

/// Lints all non-vendor ES-module `.js`/`.mjs` files in `plugin_root`, validating forbidden DOM
/// sinks, relative import containment/existence, and circular ES-module imports via 3-color DFS.
#[must_use]
pub fn lint_js_files(plugin_root: &Path, js_relative_paths: &[String]) -> LintOutcome {
    let mut outcome = LintOutcome::default();
    let mut import_graph: BTreeMap<String, BTreeSet<String>> = BTreeMap::new();

    for relative_path in js_relative_paths {
        if relative_path.starts_with("vendor/") {
            continue;
        }
        let target_path = plugin_root.join(relative_path);
        let source = match read_bounded_utf8_file(&target_path, MAX_STATIC_LINT_FILE_BYTES) {
            Ok(text) => text,
            Err(reason) => {
                outcome.errors.push(LintDiagnostic {
                    code: "js_unreadable_file",
                    line: None,
                    message: reason,
                    path: relative_path.clone(),
                });
                continue;
            }
        };

        let masked = mask_js_source(&source);
        scan_js_forbidden_sinks(relative_path, &masked.code_only, &mut outcome.errors);
        let imports = extract_js_import_specifiers(&masked.comments_stripped);
        let mut edges = BTreeSet::new();
        for (line_no, specifier) in imports {
            validate_js_import_specifier(
                plugin_root,
                relative_path,
                line_no,
                &specifier,
                &mut edges,
                &mut outcome,
            );
        }
        import_graph.insert(relative_path.clone(), edges);
    }

    detect_js_import_cycles(&import_graph, &mut outcome.errors);
    outcome
}

/// Walks `plugin_dir` (skipping VCS, build, and `vendor/` trees) to validate repository hygiene:
/// symlink rejection, committed `.nomp` archives, stray `config.nom` outside `rulesets/`, LF line
/// endings, valid UTF-8, single trailing EOF newline, zero trailing whitespace, and safe primitive
/// projection in `tests/**/*.{js,mjs}` `node:assert/strict` assertions.
#[must_use]
pub fn lint_plugin_hygiene(plugin_dir: &Path) -> Vec<LintDiagnostic> {
    let meta = match fs::symlink_metadata(plugin_dir) {
        Ok(meta) => meta,
        Err(error) => {
            return vec![LintDiagnostic {
                code: "hygiene_io_error",
                line: None,
                message: format!("Cannot inspect plugin directory: {error}"),
                path: ".".to_owned(),
            }];
        }
    };
    if is_symlink_or_reparse(&meta) || !meta.is_dir() {
        return vec![LintDiagnostic {
            code: "hygiene_invalid_root",
            line: None,
            message: "Plugin root must be a regular non-symlink directory.".to_owned(),
            path: ".".to_owned(),
        }];
    }

    let mut errors = Vec::new();
    let mut pending: Vec<(String, PathBuf)> = vec![(String::new(), plugin_dir.to_path_buf())];
    let mut scanned_entries: usize = 0;

    while let Some((prefix, current_dir)) = pending.pop() {
        let entries = match read_sorted_hygiene_entries(&current_dir) {
            Ok(list) => list,
            Err(message) => {
                let path_label = if prefix.is_empty() {
                    ".".to_owned()
                } else {
                    prefix
                };
                errors.push(LintDiagnostic {
                    code: "hygiene_io_error",
                    line: None,
                    message,
                    path: path_label,
                });
                continue;
            }
        };

        let mut child_dirs: Vec<(String, PathBuf)> = Vec::new();
        for (name_str, entry_path) in entries {
            scanned_entries = scanned_entries.saturating_add(1);
            if scanned_entries > MAX_HYGIENE_ENTRIES {
                errors.push(build_hygiene_entry_limit_diagnostic());
                return errors;
            }
            if HYGIENE_SKIP_DIRS.contains(&name_str.as_str()) {
                continue;
            }
            let relative_path = join_hygiene_relative_path(&prefix, &name_str);
            inspect_hygiene_entry(
                &entry_path,
                &name_str,
                relative_path,
                &mut child_dirs,
                &mut errors,
            );
        }

        for child in child_dirs.into_iter().rev() {
            pending.push(child);
        }
    }

    errors
}

/// Verifies `vendor/THIRD_PARTY_NOTICES.json` SHA-256 digests, approved SPDX licenses, and
/// untracked vendored files whenever `vendor/` exists in `plugin_root`.
#[must_use]
pub fn verify_vendor_directory(
    plugin_root: &Path,
    runtime_files: &[String],
) -> Vec<LintDiagnostic> {
    let vendor_root = plugin_root.join("vendor");
    let vendor_meta = match fs::symlink_metadata(&vendor_root) {
        Ok(meta) => meta,
        Err(error) if error.kind() == ErrorKind::NotFound => return Vec::new(),
        Err(error) => {
            return vec![LintDiagnostic {
                code: "vendor_io_error",
                line: None,
                message: format!("Failed to inspect vendor directory: {error}"),
                path: "vendor".to_owned(),
            }];
        }
    };
    if is_symlink_or_reparse(&vendor_meta) || !vendor_meta.is_dir() {
        return vec![LintDiagnostic {
            code: "vendor_invalid_dir",
            line: None,
            message: "Plugin vendor path must be a regular non-symlink directory.".to_owned(),
            path: "vendor".to_owned(),
        }];
    }

    let manifest_rel = "vendor/THIRD_PARTY_NOTICES.json";
    let manifest_path = vendor_root.join(VENDOR_MANIFEST_FILENAME);
    let manifest_text = match read_bounded_utf8_file(&manifest_path, MAX_VENDOR_MANIFEST_BYTES) {
        Ok(text) => text,
        Err(reason) => {
            return vec![LintDiagnostic {
                code: "vendor_missing_manifest",
                line: None,
                message: format!("Missing or unreadable vendor manifest ({reason})."),
                path: manifest_rel.to_owned(),
            }];
        }
    };
    let parsed: Value = match serde_json::from_str(&manifest_text) {
        Ok(value) => value,
        Err(error) => {
            return vec![LintDiagnostic {
                code: "vendor_invalid_json",
                line: None,
                message: format!("Invalid JSON in vendor manifest: {error}"),
                path: manifest_rel.to_owned(),
            }];
        }
    };
    let Some(packages) = parsed.get("packages").and_then(Value::as_array) else {
        return vec![LintDiagnostic {
            code: "vendor_invalid_packages",
            line: None,
            message: "Vendor manifest `packages` must be a non-empty JSON array.".to_owned(),
            path: manifest_rel.to_owned(),
        }];
    };
    if packages.is_empty() {
        return vec![LintDiagnostic {
            code: "vendor_empty_packages",
            line: None,
            message: "Vendor manifest `packages` array must not be empty.".to_owned(),
            path: manifest_rel.to_owned(),
        }];
    }

    let mut errors = Vec::new();
    let mut declared_hashes: BTreeMap<String, String> = BTreeMap::new();
    let mut license_files: BTreeSet<String> = BTreeSet::new();

    for (index, package) in packages.iter().enumerate() {
        collect_vendor_package(
            package,
            index,
            &vendor_root,
            manifest_rel,
            &mut declared_hashes,
            &mut license_files,
            &mut errors,
        );
    }

    verify_vendor_files_against_digests(
        &vendor_root,
        runtime_files,
        &declared_hashes,
        &license_files,
        manifest_rel,
        &mut errors,
    );
    errors
}

/// Checks whether a `z-index` property value parses to an integer exceeding `MAX_PLUGIN_CSS_Z_INDEX`.
fn check_z_index_declaration(bytes: &[u8], value_start: usize, state: &mut CssScanState<'_>) {
    if state.current_property != "z-index" {
        return;
    }
    let mut cursor = value_start;
    while cursor < bytes.len() && bytes[cursor].is_ascii_whitespace() {
        cursor += 1;
    }
    let num_start = cursor;
    if cursor < bytes.len() && matches!(bytes[cursor], b'+' | b'-') {
        cursor += 1;
    }
    let digits_start = cursor;
    while cursor < bytes.len() && bytes[cursor].is_ascii_digit() {
        cursor += 1;
    }
    if cursor == digits_start {
        return;
    }
    if bytes.get(cursor).is_some_and(|&next| {
        !(next.is_ascii_whitespace() || matches!(next, b';' | b'}' | b'!' | b'/'))
    }) {
        return;
    }
    let Ok(token) = std::str::from_utf8(&bytes[num_start..cursor]) else {
        return;
    };
    let Ok(value) = token.parse::<i64>() else {
        return;
    };
    if value > MAX_PLUGIN_CSS_Z_INDEX {
        state.push_error(
            "css_z_index_exceeded",
            format!(
                "Plugin CSS `z-index: {value}` exceeds maximum allowed value ({MAX_PLUGIN_CSS_Z_INDEX})."
            ),
        );
    }
}

/// Validates one package entry inside `vendor/THIRD_PARTY_NOTICES.json`.
fn collect_vendor_package(
    package: &Value,
    index: usize,
    vendor_root: &Path,
    manifest_rel: &str,
    declared_hashes: &mut BTreeMap<String, String>,
    license_files: &mut BTreeSet<String>,
    errors: &mut Vec<LintDiagnostic>,
) {
    let Some(obj) = package.as_object() else {
        errors.push(LintDiagnostic {
            code: "vendor_invalid_package",
            line: None,
            message: format!("`packages[{index}]` must be a JSON object."),
            path: manifest_rel.to_owned(),
        });
        return;
    };
    let name_ok = obj
        .get("name")
        .and_then(Value::as_str)
        .is_some_and(|value| !value.trim().is_empty());
    if !name_ok {
        errors.push(LintDiagnostic {
            code: "vendor_invalid_name",
            line: None,
            message: format!("`packages[{index}].name` must be a non-empty string."),
            path: manifest_rel.to_owned(),
        });
    }
    let version_ok = obj
        .get("version")
        .and_then(Value::as_str)
        .is_some_and(|value| !value.trim().is_empty());
    if !version_ok {
        errors.push(LintDiagnostic {
            code: "vendor_invalid_version",
            line: None,
            message: format!("`packages[{index}].version` must be a non-empty string."),
            path: manifest_rel.to_owned(),
        });
    }
    let spdx = obj.get("spdxLicense").and_then(Value::as_str).unwrap_or("");
    if !APPROVED_VENDOR_SPDX_LICENSES.contains(&spdx) {
        errors.push(LintDiagnostic {
            code: "vendor_unapproved_license",
            line: None,
            message: format!(
                "`packages[{index}].spdxLicense` `{spdx}` is not in the approved SPDX allowlist."
            ),
            path: manifest_rel.to_owned(),
        });
    }
    let source_ok = obj
        .get("sourceUrl")
        .and_then(Value::as_str)
        .is_some_and(|url| url.starts_with("https://"));
    if !source_ok {
        errors.push(LintDiagnostic {
            code: "vendor_invalid_source_url",
            line: None,
            message: format!("`packages[{index}].sourceUrl` must start with `https://`."),
            path: manifest_rel.to_owned(),
        });
    }
    match obj.get("licenseFile").and_then(Value::as_str) {
        Some(license_rel) if is_safe_vendor_rel_path(license_rel) => {
            let license_path = vendor_root.join(license_rel);
            let exists_regular = fs::symlink_metadata(&license_path)
                .is_ok_and(|meta| !is_symlink_or_reparse(&meta) && meta.is_file());
            if exists_regular {
                license_files.insert(license_rel.to_owned());
            } else {
                errors.push(LintDiagnostic {
                    code: "vendor_missing_license_file",
                    line: None,
                    message: format!("Missing declared vendor license file `{license_rel}`."),
                    path: manifest_rel.to_owned(),
                });
            }
        }
        _ => {
            errors.push(LintDiagnostic {
                code: "vendor_invalid_license_file",
                line: None,
                message: format!("`packages[{index}].licenseFile` must be a safe relative path."),
                path: manifest_rel.to_owned(),
            });
        }
    }

    let Some(file_map) = obj.get("files").and_then(Value::as_object) else {
        errors.push(LintDiagnostic {
            code: "vendor_missing_files",
            line: None,
            message: format!("`packages[{index}].files` must be a non-empty JSON object."),
            path: manifest_rel.to_owned(),
        });
        return;
    };
    if file_map.is_empty() {
        errors.push(LintDiagnostic {
            code: "vendor_empty_files",
            line: None,
            message: format!("`packages[{index}].files` must not be empty."),
            path: manifest_rel.to_owned(),
        });
        return;
    }

    for (rel_vendor_file, raw_digest) in file_map {
        validate_single_vendor_entry(
            rel_vendor_file,
            raw_digest,
            manifest_rel,
            declared_hashes,
            errors,
        );
    }
}

/// Validates one file digest entry inside `packages[i].files` of `THIRD_PARTY_NOTICES.json`.
fn validate_single_vendor_entry(
    rel_vendor_file: &str,
    raw_digest: &Value,
    manifest_rel: &str,
    declared_hashes: &mut BTreeMap<String, String>,
    errors: &mut Vec<LintDiagnostic>,
) {
    if !is_safe_vendor_rel_path(rel_vendor_file) {
        errors.push(LintDiagnostic {
            code: "vendor_invalid_file_path",
            line: None,
            message: format!("Invalid vendor file path `{rel_vendor_file}`."),
            path: manifest_rel.to_owned(),
        });
        return;
    }
    let Some(expected_sha) = raw_digest.as_str() else {
        errors.push(LintDiagnostic {
            code: "vendor_invalid_sha256",
            line: None,
            message: format!("SHA-256 digest for `{rel_vendor_file}` must be a string."),
            path: manifest_rel.to_owned(),
        });
        return;
    };
    if !is_valid_sha256_hex(expected_sha) {
        errors.push(LintDiagnostic {
            code: "vendor_invalid_sha256",
            line: None,
            message: format!(
                "Invalid SHA-256 digest for `{rel_vendor_file}` (expected 64 lowercase hex characters)."
            ),
            path: manifest_rel.to_owned(),
        });
        return;
    }
    if declared_hashes.contains_key(rel_vendor_file) {
        errors.push(LintDiagnostic {
            code: "vendor_duplicate_file",
            line: None,
            message: format!("Duplicate vendor file entry `{rel_vendor_file}`."),
            path: manifest_rel.to_owned(),
        });
        return;
    }
    declared_hashes.insert(rel_vendor_file.to_owned(), expected_sha.to_owned());
}

/// Detects circular ES-module imports via deterministic iterative three-color DFS.
fn detect_js_import_cycles(
    graph: &BTreeMap<String, BTreeSet<String>>,
    errors: &mut Vec<LintDiagnostic>,
) {
    let mut color: BTreeMap<&str, u8> = BTreeMap::new();
    let mut reported: BTreeSet<String> = BTreeSet::new();

    for start in graph.keys() {
        if color.get(start.as_str()).copied().unwrap_or(0) != 0 {
            continue;
        }
        let mut stack_nodes: Vec<&str> = vec![start.as_str()];
        let mut stack_neighbors: Vec<Vec<&str>> = vec![neighbors_for(graph, start.as_str())];
        let mut stack_indices: Vec<usize> = vec![0];
        color.insert(start.as_str(), 1);

        while let Some(&current) = stack_nodes.last() {
            let next_idx = stack_indices.last().copied().unwrap_or(0);
            let neighbor_opt = stack_neighbors
                .last()
                .and_then(|list| list.get(next_idx).copied());

            if let Some(next_node) = neighbor_opt {
                if let Some(counter) = stack_indices.last_mut() {
                    *counter += 1;
                }
                let next_color = color.get(next_node).copied().unwrap_or(0);
                if next_color == 1 {
                    if let Some(cycle_pos) = stack_nodes.iter().position(|&node| node == next_node)
                    {
                        let mut chain = String::new();
                        for node in &stack_nodes[cycle_pos..] {
                            chain.push_str(node);
                            chain.push_str(" -> ");
                        }
                        chain.push_str(next_node);
                        if reported.insert(chain.clone()) {
                            let mut message = String::with_capacity(30 + chain.len());
                            message.push_str("Circular ES-module import: ");
                            message.push_str(&chain);
                            errors.push(LintDiagnostic {
                                code: "js_circular_import",
                                line: None,
                                message,
                                path: current.to_owned(),
                            });
                        }
                    }
                } else if next_color == 0 {
                    color.insert(next_node, 1);
                    stack_nodes.push(next_node);
                    stack_neighbors.push(neighbors_for(graph, next_node));
                    stack_indices.push(0);
                }
            } else {
                color.insert(current, 2);
                stack_nodes.pop();
                stack_neighbors.pop();
                stack_indices.pop();
            }
        }
    }
}

/// Extracts `(1-based line, specifier)` pairs for static `import`/`export ... from` and dynamic `import(...)`.
fn extract_js_import_specifiers(comments_stripped: &str) -> Vec<(usize, String)> {
    let bytes = comments_stripped.as_bytes();
    let len = bytes.len();
    let mut results = Vec::new();
    let mut line: usize = 1;
    let mut index: usize = 0;

    while index < len {
        let byte = bytes[index];
        if byte == b'\n' {
            line += 1;
            index += 1;
            continue;
        }
        if matches!(byte, b'"' | b'\'' | b'`') {
            index = skip_js_string_or_template(bytes, index, byte, &mut line);
            continue;
        }
        if is_word_at(bytes, index, b"import") {
            let keyword_line = line;
            let after_kw = skip_ws_counting_lines(bytes, index + 6, &mut line);
            if bytes.get(after_kw) == Some(&b'(') {
                let inner = skip_ws_counting_lines(bytes, after_kw + 1, &mut line);
                if let Some((spec, next_pos)) = read_simple_js_string(bytes, inner) {
                    results.push((keyword_line, spec));
                    index = next_pos;
                    continue;
                }
                index = after_kw + 1;
                continue;
            }
            if let Some((spec, next_pos)) = read_simple_js_string(bytes, after_kw) {
                results.push((keyword_line, spec));
                index = next_pos;
                continue;
            }
            if let Some((spec, next_pos)) = scan_from_clause(bytes, after_kw, &mut line) {
                results.push((keyword_line, spec));
                index = next_pos;
                continue;
            }
            index = after_kw;
            continue;
        }
        if is_word_at(bytes, index, b"export") {
            let keyword_line = line;
            let after_kw = skip_ws_counting_lines(bytes, index + 6, &mut line);
            let reexport = if matches!(bytes.get(after_kw), Some(b'{' | b'*')) {
                scan_from_clause(bytes, after_kw, &mut line)
            } else {
                None
            };
            if let Some((spec, next_pos)) = reexport {
                results.push((keyword_line, spec));
                index = next_pos;
                continue;
            }
            index = after_kw;
            continue;
        }
        index += 1;
    }

    results
}

/// Returns true when `byte` is a JavaScript identifier character (`[A-Za-z0-9_$]`).
const fn is_js_ident_byte(byte: u8) -> bool {
    byte.is_ascii_alphanumeric() || byte == b'_' || byte == b'$'
}

/// Returns true when `raw` is a clean forward-slash relative path inside `vendor/`.
fn is_safe_vendor_rel_path(raw: &str) -> bool {
    if raw.is_empty()
        || raw.trim() != raw
        || raw.starts_with(['/', '\\'])
        || raw.ends_with(['/', '\\'])
        || raw.contains('\\')
    {
        return false;
    }
    raw.split('/').all(|segment| {
        !segment.is_empty() && segment != "." && segment != ".." && !segment.starts_with('.')
    })
}

/// Returns true when `metadata` represents a symbolic link or Windows reparse point.
pub(crate) fn is_symlink_or_reparse(metadata: &fs::Metadata) -> bool {
    #[cfg(windows)]
    {
        metadata.file_type().is_symlink()
            || (metadata.file_attributes() & WINDOWS_REPARSE_POINT_ATTR) != 0
    }
    #[cfg(not(windows))]
    {
        metadata.file_type().is_symlink()
    }
}

/// Returns true when `bytes[offset..]` matches exact ASCII `word` surrounded by non-JS-ident boundaries.
fn is_word_at(bytes: &[u8], offset: usize, word: &[u8]) -> bool {
    if offset > 0 && is_js_ident_byte(bytes[offset - 1]) {
        return false;
    }
    let Some(slice) = bytes.get(offset..offset + word.len()) else {
        return false;
    };
    if slice != word {
        return false;
    }
    !bytes
        .get(offset + word.len())
        .is_some_and(|&next| is_js_ident_byte(next))
}

/// Masks JavaScript comments and literals in one pass while preserving exact line counts.
fn mask_js_source(source: &str) -> MaskedJsSource {
    let bytes = source.as_bytes();
    let len = bytes.len();
    let mut code_only = Vec::with_capacity(len);
    let mut comments_stripped = Vec::with_capacity(len);
    let mut index: usize = 0;

    while index < len {
        let byte = bytes[index];
        if byte == b'/' && bytes.get(index + 1) == Some(&b'/') {
            index += 2;
            code_only.extend_from_slice(b"  ");
            comments_stripped.extend_from_slice(b"  ");
            while index < len && bytes[index] != b'\n' {
                code_only.push(b' ');
                comments_stripped.push(b' ');
                index += 1;
            }
            continue;
        }
        if byte == b'/' && bytes.get(index + 1) == Some(&b'*') {
            index += 2;
            code_only.extend_from_slice(b"  ");
            comments_stripped.extend_from_slice(b"  ");
            while index < len {
                if bytes[index] == b'*' && bytes.get(index + 1) == Some(&b'/') {
                    code_only.extend_from_slice(b"  ");
                    comments_stripped.extend_from_slice(b"  ");
                    index += 2;
                    break;
                }
                let replacement = if bytes[index] == b'\n' { b'\n' } else { b' ' };
                code_only.push(replacement);
                comments_stripped.push(replacement);
                index += 1;
            }
            continue;
        }
        if matches!(byte, b'"' | b'\'' | b'`') {
            let quote = byte;
            code_only.push(b' ');
            comments_stripped.push(quote);
            index += 1;
            let mut escaped = false;
            while index < len {
                let ch = bytes[index];
                comments_stripped.push(ch);
                code_only.push(if ch == b'\n' { b'\n' } else { b' ' });
                index += 1;
                if escaped {
                    escaped = false;
                    continue;
                }
                if ch == b'\\' {
                    escaped = true;
                    continue;
                }
                if ch == quote {
                    break;
                }
            }
            continue;
        }
        code_only.push(byte);
        comments_stripped.push(byte);
        index += 1;
    }

    MaskedJsSource {
        code_only: String::from_utf8(code_only).unwrap_or_default(),
        comments_stripped: String::from_utf8(comments_stripped).unwrap_or_default(),
    }
}

/// Returns the matched prefix length (`4` for `html`, `5` for `:root`) when `bytes[offset..]`
/// starts a root selector token on clean CSS identifier boundaries.
fn match_root_selector_prefix(bytes: &[u8], offset: usize) -> Option<usize> {
    if offset > 0 {
        let prev = bytes[offset - 1];
        if prev.is_ascii_alphanumeric() || matches!(prev, b'-' | b'_' | b'.' | b'#' | b':') {
            return None;
        }
    }
    let candidates: [&[u8]; 2] = [b"html", b":root"];
    for candidate in candidates {
        let end = offset + candidate.len();
        let matches_prefix = bytes
            .get(offset..end)
            .is_some_and(|slice| slice.eq_ignore_ascii_case(candidate));
        if !matches_prefix {
            continue;
        }
        let boundary_after = !bytes
            .get(end)
            .is_some_and(|&next| next.is_ascii_alphanumeric() || next == b'-' || next == b'_');
        if boundary_after {
            return Some(candidate.len());
        }
    }
    None
}

/// Returns `Some(name)` when `bytes[offset..]` begins a hardcoded `rgb(`, `rgba(`, `hsl(`, or `hsla(`.
fn matches_css_color_function(bytes: &[u8], offset: usize) -> Option<&'static str> {
    if offset > 0 {
        let prev = bytes[offset - 1];
        if prev.is_ascii_alphanumeric() || prev == b'-' || prev == b'_' {
            return None;
        }
    }
    for name in ["rgba", "rgb", "hsla", "hsl"] {
        let prefix_matches = bytes
            .get(offset..offset + name.len())
            .is_some_and(|candidate| candidate.eq_ignore_ascii_case(name.as_bytes()));
        if prefix_matches && bytes.get(offset + name.len()) == Some(&b'(') {
            return Some(name);
        }
    }
    None
}

/// Returns true when `bytes[offset..]` begins a 3-, 4-, 6-, or 8-digit CSS `#hex` color literal.
fn matches_css_hex_color(bytes: &[u8], offset: usize) -> bool {
    let mut count: usize = 0;
    let mut cursor = offset + 1;
    while cursor < bytes.len() && bytes[cursor].is_ascii_hexdigit() {
        count += 1;
        cursor += 1;
    }
    if !matches!(count, 3 | 4 | 6 | 8) {
        return false;
    }
    !bytes
        .get(cursor)
        .is_some_and(|&next| next.is_ascii_alphanumeric() || next == b'-' || next == b'_')
}

/// Returns true when `bytes[offset..]` starts the `data-density` attribute name inside `[...]`.
fn matches_data_density_attr_start(bytes: &[u8], offset: usize) -> bool {
    let mut cursor = offset;
    while cursor < bytes.len() && bytes[cursor].is_ascii_whitespace() {
        cursor += 1;
    }
    let attr_len = 12;
    let Some(name) = bytes.get(cursor..cursor + attr_len) else {
        return false;
    };
    if !name.eq_ignore_ascii_case(b"data-density") {
        return false;
    }
    cursor += attr_len;
    while cursor < bytes.len() && bytes[cursor].is_ascii_whitespace() {
        cursor += 1;
    }
    bytes
        .get(cursor)
        .is_some_and(|&delim| matches!(delim, b']' | b'=' | b'~' | b'|' | b'^' | b'$' | b'*'))
}

/// Returns true when `bytes[offset..]` begins a CSS `!important` directive.
fn matches_important_directive(bytes: &[u8], offset: usize) -> bool {
    let mut cursor = offset + 1;
    while cursor < bytes.len() && bytes[cursor].is_ascii_whitespace() {
        cursor += 1;
    }
    let Some(word) = bytes.get(cursor..cursor + 9) else {
        return false;
    };
    if !word.eq_ignore_ascii_case(b"important") {
        return false;
    }
    !bytes
        .get(cursor + 9)
        .is_some_and(|&next| next.is_ascii_alphanumeric() || next == b'-' || next == b'_')
}

/// Returns the root selector prefix length (`4` for `html`, `5` for `:root`) when
/// `bytes[offset..]` starts a compound root selector matching retired host `data-density`.
fn matches_removed_host_density_selector(bytes: &[u8], offset: usize) -> Option<usize> {
    let prefix_len = match_root_selector_prefix(bytes, offset)?;
    let start = offset + prefix_len;
    let limit = bytes
        .len()
        .min(start.saturating_add(MAX_CSS_SELECTOR_LOOKAHEAD_BYTES));
    let window = &bytes[..limit];
    let mut cursor = start;
    let mut bracket_depth: usize = 0;
    let mut paren_depth: usize = 0;
    let mut in_has_paren = false;
    let mut paren_targets_non_root = false;

    while cursor < limit {
        let ch = window[cursor];
        if ch == b'/' && window.get(cursor + 1) == Some(&b'*') {
            let mut ignored_line = 0;
            cursor = skip_block_comment(window, cursor + 2, &mut ignored_line);
            continue;
        }
        if ch == b'"' || ch == b'\'' {
            let mut ignored_line = 0;
            cursor = skip_quoted_string(window, cursor, ch, &mut ignored_line);
            continue;
        }
        if bracket_depth == 0
            && paren_depth == 0
            && (matches!(ch, b'{' | b'}' | b';' | b',' | b'>' | b'+' | b'~')
                || ch.is_ascii_whitespace())
        {
            return None;
        }
        if ch == b'[' {
            if bracket_depth == 0
                && (paren_depth == 0 || (!in_has_paren && !paren_targets_non_root))
                && matches_data_density_attr_start(window, cursor + 1)
            {
                return Some(prefix_len);
            }
            bracket_depth += 1;
        } else if ch == b']' {
            bracket_depth = bracket_depth.saturating_sub(1);
        } else if ch == b'(' {
            if paren_depth == 0 {
                in_has_paren = window
                    .get(cursor.saturating_sub(4)..cursor)
                    .is_some_and(|tail| tail.eq_ignore_ascii_case(b":has"));
                paren_targets_non_root = in_has_paren;
            }
            paren_depth += 1;
        } else if ch == b')' {
            paren_depth = paren_depth.saturating_sub(1);
            if paren_depth == 0 {
                in_has_paren = false;
                paren_targets_non_root = false;
            }
        } else if paren_depth > 0 && bracket_depth == 0 {
            if ch == b',' {
                paren_targets_non_root = in_has_paren;
            } else if matches!(ch, b'.' | b'#' | b'>' | b'+' | b'~') || ch.is_ascii_alphanumeric() {
                paren_targets_non_root = true;
            }
        }
        cursor += 1;
    }
    None
}

/// Returns sorted outgoing neighbors of `node` in `graph`.
fn neighbors_for<'a>(graph: &'a BTreeMap<String, BTreeSet<String>>, node: &str) -> Vec<&'a str> {
    graph
        .get(node)
        .map_or_else(Vec::new, |set| set.iter().map(String::as_str).collect())
}

/// Reads at most `max_bytes` from a verified non-symlink regular file into a byte vector.
fn read_bounded_bytes(path: &Path, max_bytes: usize) -> Result<Vec<u8>, String> {
    let meta = fs::symlink_metadata(path)
        .map_err(|error| format!("Cannot read file metadata: {error}"))?;
    if is_symlink_or_reparse(&meta) || !meta.is_file() {
        return Err("File must be a regular non-symlink file.".to_owned());
    }
    let file_len = usize::try_from(meta.len()).unwrap_or(usize::MAX);
    if file_len > max_bytes {
        return Err(format!(
            "File exceeds maximum allowed size ({max_bytes} bytes)."
        ));
    }
    let file = File::open(path).map_err(|error| format!("Cannot open file: {error}"))?;
    let metadata = file
        .metadata()
        .map_err(|error| format!("Cannot inspect opened file metadata: {error}"))?;
    if !metadata.is_file() {
        return Err("File must be a regular non-symlink file.".to_owned());
    }
    let mut bytes = Vec::with_capacity(file_len.min(64 * 1024));
    let limit = u64::try_from(max_bytes)
        .unwrap_or(u64::MAX)
        .saturating_add(1);
    file.take(limit)
        .read_to_end(&mut bytes)
        .map_err(|error| format!("Cannot read file: {error}"))?;
    if bytes.len() > max_bytes {
        return Err(format!(
            "File exceeds maximum allowed size ({max_bytes} bytes)."
        ));
    }
    Ok(bytes)
}

/// Reads at most `max_bytes` from a verified non-symlink regular file as UTF-8.
fn read_bounded_utf8_file(path: &Path, max_bytes: usize) -> Result<String, String> {
    let bytes = read_bounded_bytes(path, max_bytes)?;
    String::from_utf8(bytes).map_err(|_| "File must be valid UTF-8.".to_owned())
}

/// Reads a single-line single- or double-quoted JS string literal starting at `offset`.
fn read_simple_js_string(bytes: &[u8], offset: usize) -> Option<(String, usize)> {
    let quote = *bytes.get(offset)?;
    if quote != b'"' && quote != b'\'' {
        return None;
    }
    let mut cursor = offset + 1;
    let mut value = Vec::new();
    while cursor < bytes.len() {
        let ch = bytes[cursor];
        if ch == b'\n' || ch == b'\r' {
            return None;
        }
        if ch == b'\\' {
            let escaped = *bytes.get(cursor + 1)?;
            value.push(escaped);
            cursor += 2;
            continue;
        }
        if ch == quote {
            let decoded = String::from_utf8(value).ok()?;
            return Some((decoded, cursor + 1));
        }
        value.push(ch);
        cursor += 1;
    }
    None
}

/// Lexically resolves a relative JS import specifier against `importer_rel` inside plugin root.
fn resolve_relative_module_path(importer_rel: &str, specifier: &str) -> Result<String, String> {
    if specifier.contains('\\') || specifier.as_bytes().contains(&0) {
        return Err(format!(
            "Relative JS import `{specifier}` contains forbidden path separators or NUL bytes."
        ));
    }
    let mut segments: Vec<&str> = importer_rel
        .rsplit_once('/')
        .map_or_else(Vec::new, |(parent, _)| parent.split('/').collect());

    for raw_part in specifier.split('/') {
        match raw_part {
            "" | "." => {}
            ".." => {
                if segments.pop().is_none() {
                    return Err(format_escaping_import_error(specifier));
                }
            }
            part => segments.push(part),
        }
    }
    if segments.is_empty() {
        return Err(format!(
            "Relative JS import `{specifier}` does not resolve to a file."
        ));
    }
    let normalized = segments.join("/");
    validate_manifest_runtime_path(&normalized).map_err(|_| {
        format!("Relative JS import `{specifier}` resolves to invalid runtime path `{normalized}`.")
    })
}

/// Scans forward from an `import`/`export` clause for `from "<spec>"` before statement termination.
fn scan_from_clause(bytes: &[u8], start: usize, line: &mut usize) -> Option<(String, usize)> {
    let mut cursor = start;
    while cursor < bytes.len() {
        let byte = bytes[cursor];
        if byte == b'\n' {
            *line += 1;
            cursor += 1;
            continue;
        }
        if byte == b';' {
            return None;
        }
        if matches!(byte, b'"' | b'\'' | b'`') {
            cursor = skip_js_string_or_template(bytes, cursor, byte, line);
            continue;
        }
        if is_word_at(bytes, cursor, b"from") {
            let after_from = skip_ws_counting_lines(bytes, cursor + 4, line);
            return read_simple_js_string(bytes, after_from);
        }
        cursor += 1;
    }
    None
}

/// Scans comment-and-string-masked JavaScript for forbidden DOM sinks, dynamic code, barrel
/// re-exports, and direct Tauri runtime access.
fn scan_js_forbidden_sinks(relative_path: &str, code_only: &str, errors: &mut Vec<LintDiagnostic>) {
    for (line_idx, raw_line) in code_only.lines().enumerate() {
        let line_no = line_idx + 1;
        let bytes = raw_line.as_bytes();
        let trimmed = raw_line.trim_start();

        if trimmed.starts_with("export") && matches_barrel_export(trimmed) {
            errors.push(LintDiagnostic {
                code: "js_forbidden_wildcard_export",
                line: Some(line_no),
                message: "Forbidden wildcard re-export `export * from`.".to_owned(),
                path: relative_path.to_owned(),
            });
        }

        let mut index: usize = 0;
        while index < bytes.len() {
            if bytes[index] == b'.' {
                if is_member_at(bytes, index + 1, b"innerHTML") {
                    errors.push(LintDiagnostic {
                        code: "js_forbidden_dom_sink",
                        line: Some(line_no),
                        message: "Forbidden DOM sink `.innerHTML`.".to_owned(),
                        path: relative_path.to_owned(),
                    });
                } else if is_member_at(bytes, index + 1, b"outerHTML") {
                    errors.push(LintDiagnostic {
                        code: "js_forbidden_dom_sink",
                        line: Some(line_no),
                        message: "Forbidden DOM sink `.outerHTML`.".to_owned(),
                        path: relative_path.to_owned(),
                    });
                } else if is_member_at(bytes, index + 1, b"insertAdjacentHTML") {
                    errors.push(LintDiagnostic {
                        code: "js_forbidden_dom_sink",
                        line: Some(line_no),
                        message: "Forbidden DOM sink `.insertAdjacentHTML`.".to_owned(),
                        path: relative_path.to_owned(),
                    });
                } else if is_member_at(bytes, index + 1, b"srcdoc")
                    && matches_assignment_equals(bytes, index + 7)
                {
                    errors.push(LintDiagnostic {
                        code: "js_forbidden_dom_sink",
                        line: Some(line_no),
                        message: "Forbidden iframe `.srcdoc` assignment.".to_owned(),
                        path: relative_path.to_owned(),
                    });
                }
            } else if is_word_at(bytes, index, b"document")
                && matches_document_write(bytes, index + 8)
            {
                errors.push(LintDiagnostic {
                    code: "js_forbidden_dom_sink",
                    line: Some(line_no),
                    message: "Forbidden DOM sink `document.write`.".to_owned(),
                    path: relative_path.to_owned(),
                });
            } else if is_word_at(bytes, index, b"eval")
                && (index == 0 || bytes[index - 1] != b'.')
                && follows_with_open_paren(bytes, index + 4)
            {
                errors.push(LintDiagnostic {
                    code: "js_forbidden_eval",
                    line: Some(line_no),
                    message: "Forbidden dynamic code execution `eval()`.".to_owned(),
                    path: relative_path.to_owned(),
                });
            } else if is_word_at(bytes, index, b"new") && matches_new_function(bytes, index + 3) {
                errors.push(LintDiagnostic {
                    code: "js_forbidden_new_function",
                    line: Some(line_no),
                    message: "Forbidden dynamic code execution `new Function`.".to_owned(),
                    path: relative_path.to_owned(),
                });
            } else if is_word_at(bytes, index, b"__TAURI__")
                || is_word_at(bytes, index, b"__TAURI_INTERNALS__")
            {
                errors.push(LintDiagnostic {
                    code: "js_forbidden_tauri_global",
                    line: Some(line_no),
                    message: "Direct Tauri global access is forbidden in plugins.".to_owned(),
                    path: relative_path.to_owned(),
                });
            }
            index += 1;
        }
    }
}

/// Formats a hardcoded CSS color function diagnostic message outside the scanner loop.
fn format_css_color_func_error(func_name: &str) -> String {
    format!(
        "Plugin CSS must use STRAT-UI Tier 2 custom properties instead of hardcoded `{func_name}(`."
    )
}

/// Formats a root-escaping relative import error outside segment iteration loops.
fn format_escaping_import_error(specifier: &str) -> String {
    format!("Relative JS import `{specifier}` escapes plugin package root.")
}

/// Returns true when the next non-whitespace byte after `offset` equals `target`.
fn follows_with_byte(bytes: &[u8], mut offset: usize, target: u8) -> bool {
    while offset < bytes.len() && bytes[offset].is_ascii_whitespace() {
        offset += 1;
    }
    bytes.get(offset) == Some(&target)
}

/// Returns true when the next non-whitespace byte after `offset` is `(`.
fn follows_with_open_paren(bytes: &[u8], offset: usize) -> bool {
    follows_with_byte(bytes, offset, b'(')
}

/// Returns true when `bytes[offset..]` begins with whitespace followed by assignment `=` (not `==`).
fn matches_assignment_equals(bytes: &[u8], mut offset: usize) -> bool {
    while offset < bytes.len() && bytes[offset].is_ascii_whitespace() {
        offset += 1;
    }
    bytes.get(offset) == Some(&b'=') && bytes.get(offset + 1) != Some(&b'=')
}

/// Returns true when `bytes[offset..]` starts with exact member identifier `name`.
fn is_member_at(bytes: &[u8], offset: usize, name: &[u8]) -> bool {
    let Some(slice) = bytes.get(offset..offset + name.len()) else {
        return false;
    };
    if slice != name {
        return false;
    }
    !bytes
        .get(offset + name.len())
        .is_some_and(|&next| is_js_ident_byte(next))
}

/// Returns true when trimmed statement starts with `export * from`.
fn matches_barrel_export(trimmed: &str) -> bool {
    let Some(after_export) = trimmed.strip_prefix("export") else {
        return false;
    };
    if !after_export
        .as_bytes()
        .first()
        .is_some_and(u8::is_ascii_whitespace)
    {
        return false;
    }
    let Some(after_star_raw) = after_export.trim_start().strip_prefix('*') else {
        return false;
    };
    let after_star = after_star_raw.trim_start();
    after_star.strip_prefix("from").is_some_and(|rest| {
        rest.as_bytes()
            .first()
            .is_none_or(|&byte| !is_js_ident_byte(byte))
    })
}

/// Returns true when `bytes[offset..]` matches `.write(` or `.writeln(` after `document`.
fn matches_document_write(bytes: &[u8], mut offset: usize) -> bool {
    while offset < bytes.len() && bytes[offset].is_ascii_whitespace() {
        offset += 1;
    }
    if bytes.get(offset) != Some(&b'.') {
        return false;
    }
    offset += 1;
    while offset < bytes.len() && bytes[offset].is_ascii_whitespace() {
        offset += 1;
    }
    if is_member_at(bytes, offset, b"writeln") {
        return follows_with_open_paren(bytes, offset + 7);
    }
    if is_member_at(bytes, offset, b"write") {
        return follows_with_open_paren(bytes, offset + 5);
    }
    false
}

/// Returns true when `bytes[offset..]` matches whitespace followed by `Function`.
fn matches_new_function(bytes: &[u8], mut offset: usize) -> bool {
    let start = offset;
    while offset < bytes.len() && bytes[offset].is_ascii_whitespace() {
        offset += 1;
    }
    offset > start && is_member_at(bytes, offset, b"Function")
}

/// Skips past `*/` in a CSS block comment while maintaining `line`.
fn skip_block_comment(bytes: &[u8], mut cursor: usize, line: &mut usize) -> usize {
    while cursor < bytes.len() {
        if bytes[cursor] == b'\n' {
            *line += 1;
        } else if bytes[cursor] == b'*' && bytes.get(cursor + 1) == Some(&b'/') {
            return cursor + 2;
        }
        cursor += 1;
    }
    bytes.len()
}

/// Skips past a JS string or template literal while maintaining `line`.
fn skip_js_string_or_template(bytes: &[u8], start: usize, quote: u8, line: &mut usize) -> usize {
    let mut cursor = start + 1;
    let mut escaped = false;
    while cursor < bytes.len() {
        let ch = bytes[cursor];
        if ch == b'\n' {
            *line += 1;
        }
        cursor += 1;
        if escaped {
            escaped = false;
            continue;
        }
        if ch == b'\\' {
            escaped = true;
            continue;
        }
        if ch == quote {
            break;
        }
    }
    cursor
}

/// Skips past a CSS quoted string while maintaining `line`.
fn skip_quoted_string(bytes: &[u8], start: usize, quote: u8, line: &mut usize) -> usize {
    skip_js_string_or_template(bytes, start, quote, line)
}

/// Advances `cursor` past ASCII whitespace while counting newlines in `line`.
fn skip_ws_counting_lines(bytes: &[u8], mut cursor: usize, line: &mut usize) -> usize {
    while cursor < bytes.len() && bytes[cursor].is_ascii_whitespace() {
        if bytes[cursor] == b'\n' {
            *line += 1;
        }
        cursor += 1;
    }
    cursor
}

/// Validates one extracted JS module import specifier and updates `edges` / `outcome`.
fn validate_js_import_specifier(
    plugin_root: &Path,
    importer_rel: &str,
    line_no: usize,
    specifier: &str,
    edges: &mut BTreeSet<String>,
    outcome: &mut LintOutcome,
) {
    let lowered = specifier.to_ascii_lowercase();
    if lowered.starts_with("http://")
        || lowered.starts_with("https://")
        || lowered.starts_with("data:")
        || lowered.starts_with("blob:")
    {
        outcome.errors.push(LintDiagnostic {
            code: "js_forbidden_remote_import",
            line: Some(line_no),
            message: format!("Remote or dynamic-URL JS import `{specifier}` is forbidden."),
            path: importer_rel.to_owned(),
        });
        return;
    }
    if specifier.starts_with('/') {
        outcome.errors.push(LintDiagnostic {
            code: "js_absolute_import",
            line: Some(line_no),
            message: format!("Absolute JS import `{specifier}` is forbidden; use relative paths."),
            path: importer_rel.to_owned(),
        });
        return;
    }
    if !specifier.starts_with('.') {
        outcome.warnings.push(LintDiagnostic {
            code: "js_bare_specifier",
            line: Some(line_no),
            message: format!(
                "Bare module specifier `{specifier}` cannot resolve without vendoring under `vendor/`."
            ),
            path: importer_rel.to_owned(),
        });
        return;
    }

    match resolve_relative_module_path(importer_rel, specifier) {
        Ok(resolved_rel) => {
            let target_path = plugin_root.join(&resolved_rel);
            let exists_regular = fs::symlink_metadata(&target_path)
                .is_ok_and(|meta| !is_symlink_or_reparse(&meta) && meta.is_file());
            if !exists_regular {
                outcome.errors.push(LintDiagnostic {
                    code: "js_broken_relative_import",
                    line: Some(line_no),
                    message: format!(
                        "Relative JS import `{specifier}` points to missing file `{resolved_rel}`."
                    ),
                    path: importer_rel.to_owned(),
                });
                return;
            }
            edges.insert(resolved_rel);
        }
        Err(reason) => {
            outcome.errors.push(LintDiagnostic {
                code: "js_import_escapes_root",
                line: Some(line_no),
                message: reason,
                path: importer_rel.to_owned(),
            });
        }
    }
}

/// Verifies every file under `vendor/` is tracked and matches its declared SHA-256 digest.
fn verify_vendor_files_against_digests(
    vendor_root: &Path,
    runtime_files: &[String],
    declared_hashes: &BTreeMap<String, String>,
    license_files: &BTreeSet<String>,
    manifest_rel: &str,
    errors: &mut Vec<LintDiagnostic>,
) {
    for rel in runtime_files {
        let Some(vendor_rel) = rel.strip_prefix("vendor/") else {
            continue;
        };
        if vendor_rel == VENDOR_MANIFEST_FILENAME || license_files.contains(vendor_rel) {
            continue;
        }
        if !declared_hashes.contains_key(vendor_rel) {
            errors.push(build_untracked_vendor_diagnostic(vendor_rel, manifest_rel));
        }
    }

    for (vendor_rel, expected_sha) in declared_hashes {
        verify_single_vendor_file_digest(
            vendor_root,
            vendor_rel,
            expected_sha,
            manifest_rel,
            errors,
        );
    }
}

/// Builds a diagnostic when Stage 8 hygiene exceeds `MAX_HYGIENE_ENTRIES`.
fn build_hygiene_entry_limit_diagnostic() -> LintDiagnostic {
    LintDiagnostic {
        code: "hygiene_entry_limit_exceeded",
        line: None,
        message: format!(
            "Plugin directory exceeds maximum hygiene scan entries ({MAX_HYGIENE_ENTRIES})."
        ),
        path: ".".to_owned(),
    }
}

/// Builds a Stage 8 I/O error diagnostic outside traversal loops.
fn build_hygiene_io_diagnostic(relative_path: String, error: &std::io::Error) -> LintDiagnostic {
    LintDiagnostic {
        code: "hygiene_io_error",
        line: None,
        message: format!("Cannot inspect path during hygiene scan: {error}"),
        path: relative_path,
    }
}

/// Returns true when `first_arg` contains a raw DOM-node lookup or traversal expression.
fn contains_dom_node_expression(first_arg: &[u8]) -> bool {
    let mut pos: usize = 0;
    while pos < first_arg.len() {
        let is_dom_node = (is_word_at(first_arg, pos, b"querySelector")
            && follows_with_byte(first_arg, pos + 13, b'('))
            || (is_word_at(first_arg, pos, b"getElementById")
                && follows_with_byte(first_arg, pos + 14, b'('))
            || is_word_at(first_arg, pos, b"activeElement")
            || is_word_at(first_arg, pos, b"parentNode")
            || is_word_at(first_arg, pos, b"firstChild")
            || (is_word_at(first_arg, pos, b"children")
                && follows_with_byte(first_arg, pos + 8, b'['));
        if is_dom_node {
            return true;
        }
        pos += 1;
    }
    false
}

/// Returns true when `first_arg` projects a DOM node to a primitive value or boolean comparison.
fn contains_primitive_projection(first_arg: &[u8]) -> bool {
    let mut pos: usize = 0;
    while pos < first_arg.len() {
        if first_arg
            .get(pos..pos + 3)
            .is_some_and(|slice| slice == b"===" || slice == b"!==")
        {
            return true;
        }
        if first_arg[pos] == b'.' {
            let mut member_pos = pos + 1;
            while member_pos < first_arg.len() && first_arg[member_pos].is_ascii_whitespace() {
                member_pos += 1;
            }
            if UNSAFE_ASSERT_SAFE_PROPS
                .iter()
                .any(|prop| is_member_at(first_arg, member_pos, prop))
            {
                return true;
            }
            if UNSAFE_ASSERT_SAFE_METHODS.iter().any(|method| {
                is_member_at(first_arg, member_pos, method)
                    && follows_with_byte(first_arg, member_pos + method.len(), b'(')
            }) {
                return true;
            }
        }
        pos += 1;
    }
    false
}

/// Returns true when `path` ends with ASCII `suffix` (case-insensitive).
fn has_ascii_suffix_ignore_case(path: &str, suffix: &str) -> bool {
    path.len() >= suffix.len()
        && path
            .get(path.len() - suffix.len()..)
            .is_some_and(|tail| tail.eq_ignore_ascii_case(suffix))
}

/// Inspects one directory entry during Stage 8 repository hygiene traversal.
fn inspect_hygiene_entry(
    entry_path: &Path,
    file_name: &str,
    relative_path: String,
    child_dirs: &mut Vec<(String, PathBuf)>,
    errors: &mut Vec<LintDiagnostic>,
) {
    let entry_meta = match fs::symlink_metadata(entry_path) {
        Ok(meta) => meta,
        Err(error) => {
            errors.push(build_hygiene_io_diagnostic(relative_path, &error));
            return;
        }
    };
    if is_symlink_or_reparse(&entry_meta) {
        errors.push(LintDiagnostic {
            code: "hygiene_symlink",
            line: None,
            message: "Symbolic links are forbidden inside plugin repositories.".to_owned(),
            path: relative_path,
        });
        return;
    }
    if entry_meta.is_dir() {
        child_dirs.push((relative_path, entry_path.to_path_buf()));
        return;
    }
    if !entry_meta.is_file() {
        return;
    }
    if has_ascii_suffix_ignore_case(file_name, ".nomp") {
        errors.push(LintDiagnostic {
            code: "hygiene_committed_nomp",
            line: None,
            message: "Packaged `.nomp` archive must not be committed in plugin source.".to_owned(),
            path: relative_path,
        });
        return;
    }
    if file_name.eq_ignore_ascii_case("config.nom") && !relative_path.starts_with("rulesets/") {
        errors.push(LintDiagnostic {
            code: "hygiene_stray_config_nom",
            line: None,
            message: "Local `config.nom` outside `rulesets/` must not be committed.".to_owned(),
            path: relative_path,
        });
        return;
    }
    if !is_hygiene_text_file(&relative_path) {
        return;
    }
    inspect_hygiene_text_file(entry_path, &relative_path, errors);
}

/// Validates LF endings, UTF-8, single EOF newline, trailing whitespace, and safe test assertions.
fn inspect_hygiene_text_file(
    entry_path: &Path,
    relative_path: &str,
    errors: &mut Vec<LintDiagnostic>,
) {
    let raw_bytes = match read_bounded_bytes(entry_path, MAX_STATIC_LINT_FILE_BYTES) {
        Ok(bytes) => bytes,
        Err(reason) => {
            errors.push(LintDiagnostic {
                code: "hygiene_unreadable_file",
                line: None,
                message: reason,
                path: relative_path.to_owned(),
            });
            return;
        }
    };
    if raw_bytes.windows(2).any(|pair| pair == b"\r\n") {
        errors.push(LintDiagnostic {
            code: "hygiene_crlf_line_ending",
            line: None,
            message: "CRLF line endings are forbidden; use LF.".to_owned(),
            path: relative_path.to_owned(),
        });
    }
    let Ok(text) = String::from_utf8(raw_bytes) else {
        errors.push(LintDiagnostic {
            code: "hygiene_invalid_utf8",
            line: None,
            message: "Text file must be valid UTF-8.".to_owned(),
            path: relative_path.to_owned(),
        });
        return;
    };
    if !text.is_empty() && !text.ends_with('\n') {
        errors.push(LintDiagnostic {
            code: "hygiene_missing_eof_newline",
            line: None,
            message: "Text file is missing a single trailing newline at EOF.".to_owned(),
            path: relative_path.to_owned(),
        });
    }
    if text.ends_with("\n\n") || text.ends_with("\r\n\r\n") {
        errors.push(LintDiagnostic {
            code: "hygiene_multiple_eof_newlines",
            line: None,
            message: "Text file has multiple blank lines at EOF.".to_owned(),
            path: relative_path.to_owned(),
        });
    }
    for (line_idx, line) in text.lines().enumerate() {
        if line.ends_with([' ', '\t']) {
            errors.push(LintDiagnostic {
                code: "hygiene_trailing_whitespace",
                line: Some(line_idx + 1),
                message: "Line contains trailing whitespace.".to_owned(),
                path: relative_path.to_owned(),
            });
            break;
        }
    }
    if relative_path.starts_with("tests/")
        && (has_ascii_suffix_ignore_case(relative_path, ".js")
            || has_ascii_suffix_ignore_case(relative_path, ".mjs"))
    {
        let masked = mask_js_source(&text);
        scan_unsafe_dom_assertions(relative_path, &masked.code_only, errors);
    }
}

/// Returns true when `relative_path` matches a hygiene-checked text file suffix.
fn is_hygiene_text_file(relative_path: &str) -> bool {
    HYGIENE_TEXT_SUFFIXES
        .iter()
        .any(|suffix| has_ascii_suffix_ignore_case(relative_path, suffix))
}

/// Joins a relative prefix and child entry name without loop `format!` allocations.
fn join_hygiene_relative_path(prefix: &str, name: &str) -> String {
    if prefix.is_empty() {
        return name.to_owned();
    }
    let mut out = String::with_capacity(prefix.len() + 1 + name.len());
    out.push_str(prefix);
    out.push('/');
    out.push_str(name);
    out
}

/// Matches `.<strictEqual|equal|deepStrictEqual|deepEqual>(` immediately after `assert`,
/// returning the byte index right after `(` while advancing `line`.
fn match_unsafe_assert_call_open(bytes: &[u8], start: usize, line: &mut usize) -> Option<usize> {
    let after_assert = skip_ws_counting_lines(bytes, start, line);
    if bytes.get(after_assert) != Some(&b'.') {
        return None;
    }
    let method_start = skip_ws_counting_lines(bytes, after_assert + 1, line);
    let matched_method = UNSAFE_ASSERT_METHODS
        .iter()
        .find(|method| is_member_at(bytes, method_start, method))?;
    let paren_pos = skip_ws_counting_lines(bytes, method_start + matched_method.len(), line);
    if bytes.get(paren_pos) != Some(&b'(') {
        return None;
    }
    Some(paren_pos + 1)
}

/// Reads and deterministically sorts directory entries under `dir`.
fn read_sorted_hygiene_entries(dir: &Path) -> Result<Vec<(String, PathBuf)>, String> {
    let read_dir = fs::read_dir(dir)
        .map_err(|error| format!("Cannot read directory during hygiene scan: {error}"))?;
    let mut entries = Vec::new();
    for entry_result in read_dir {
        let entry = entry_result.map_err(|error| error.to_string())?;
        let name = entry.file_name().to_string_lossy().into_owned();
        entries.push((name, entry.path()));
    }
    entries.sort_unstable_by(|left, right| left.0.cmp(&right.0));
    Ok(entries)
}

/// Scans forward from `arg_start` to the top-level `,` or `)` terminating the first call argument,
/// updating `line` for every newline crossed.
fn scan_first_call_argument(bytes: &[u8], arg_start: usize, line: &mut usize) -> usize {
    let mut pos = arg_start;
    let mut paren_depth: usize = 0;
    let mut bracket_depth: usize = 0;
    let mut brace_depth: usize = 0;

    while pos < bytes.len() {
        match bytes[pos] {
            b'\n' => *line += 1,
            b'(' => paren_depth += 1,
            b')' => {
                if paren_depth == 0 {
                    return pos;
                }
                paren_depth -= 1;
            }
            b'[' => bracket_depth += 1,
            b']' => bracket_depth = bracket_depth.saturating_sub(1),
            b'{' => brace_depth += 1,
            b'}' => brace_depth = brace_depth.saturating_sub(1),
            b',' if paren_depth == 0 && bracket_depth == 0 && brace_depth == 0 => {
                return pos;
            }
            _ => {}
        }
        pos += 1;
    }
    bytes.len()
}

/// Scans comment-and-string-masked test JavaScript in `O(N)` for unsafe `node:assert/strict`
/// raw DOM-node equality assertions lacking primitive projection.
fn scan_unsafe_dom_assertions(
    relative_path: &str,
    code_only: &str,
    errors: &mut Vec<LintDiagnostic>,
) {
    let bytes = code_only.as_bytes();
    let len = bytes.len();
    let mut index: usize = 0;
    let mut line: usize = 1;

    while index < len {
        if bytes[index] == b'\n' {
            line += 1;
            index += 1;
            continue;
        }
        if !is_word_at(bytes, index, b"assert") || (index > 0 && bytes[index - 1] == b'.') {
            index += 1;
            continue;
        }
        let assert_line = line;
        let mut scan_line = line;
        let Some(arg_start) = match_unsafe_assert_call_open(bytes, index + 6, &mut scan_line)
        else {
            index += 6;
            continue;
        };
        let arg_end = scan_first_call_argument(bytes, arg_start, &mut scan_line);
        let first_arg = &bytes[arg_start..arg_end];
        if contains_dom_node_expression(first_arg) && !contains_primitive_projection(first_arg) {
            errors.push(LintDiagnostic {
                code: "hygiene_unsafe_dom_assert",
                line: Some(assert_line),
                message: "Unsafe `node:assert/strict` DOM-node equality assertion; project to a primitive first.".to_owned(),
                path: relative_path.to_owned(),
            });
        }
        index = arg_end;
        line = scan_line;
    }
}

/// Builds a diagnostic for an untracked file inside `vendor/`.
fn build_untracked_vendor_diagnostic(vendor_rel: &str, manifest_rel: &str) -> LintDiagnostic {
    LintDiagnostic {
        code: "vendor_untracked_file",
        line: None,
        message: format!(
            "Untracked file `vendor/{vendor_rel}` must be pinned in `{VENDOR_MANIFEST_FILENAME}`."
        ),
        path: manifest_rel.to_owned(),
    }
}

/// Verifies one declared vendored file against its pinned SHA-256 digest.
fn verify_single_vendor_file_digest(
    vendor_root: &Path,
    vendor_rel: &str,
    expected_sha: &str,
    manifest_rel: &str,
    errors: &mut Vec<LintDiagnostic>,
) {
    let target = vendor_root.join(vendor_rel);
    match read_bounded_bytes(&target, MAX_STATIC_LINT_FILE_BYTES) {
        Ok(bytes) => {
            let actual_sha = sha256_hex(&bytes);
            if actual_sha != expected_sha {
                errors.push(LintDiagnostic {
                    code: "vendor_sha256_mismatch",
                    line: None,
                    message: format!(
                        "SHA-256 mismatch for `vendor/{vendor_rel}` (expected {expected_sha}, got {actual_sha})."
                    ),
                    path: manifest_rel.to_owned(),
                });
            }
        }
        Err(reason) => {
            errors.push(LintDiagnostic {
                code: "vendor_missing_file",
                line: None,
                message: format!(
                    "Declared vendor file `vendor/{vendor_rel}` failed check: {reason}"
                ),
                path: manifest_rel.to_owned(),
            });
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn css_linter_flags_hardcoded_colors_important_and_high_z_index_but_allows_tokens() {
        let clean = r"
/* #ff0000 and !important in comments are ignored */
#root-id {
    color: var(--text);
    background: var(--surface-alt);
    z-index: 1200;
}
";
        assert_eq!(lint_css_source("ui/clean.css", clean), Vec::new());

        let dirty = r"
.card {
    color: #ff00aa;
    background: rgba(10, 20, 30, 0.5);
    border-color: hsl(120, 50%, 50%);
    display: flex !important;
    z-index: 1201;
}
";
        let issues = lint_css_source("ui/dirty.css", dirty);
        let codes: Vec<&str> = issues.iter().map(|issue| issue.code).collect();
        assert!(codes.contains(&"css_hardcoded_hex_color"));
        assert!(codes.contains(&"css_hardcoded_color_function"));
        assert!(codes.contains(&"css_forbidden_important"));
        assert!(codes.contains(&"css_z_index_exceeded"));
    }

    #[test]
    fn css_linter_flags_removed_host_density_selectors_without_false_positives() {
        let allowed = r#"
/* html[data-density="compact"] in comments is ignored */
html[data-theme="light"] .card {
    background: var(--surface);
}
html[data-motion="reduce"] .card {
    transition: none;
}
html[data-theme="light"] .chart[data-density="high"] {
    gap: 4px;
}
html:has(.chart[data-density="high"]) .panel,
html:not(.chart[data-density="high"]) .panel {
    gap: 4px;
}
.card::after {
    content: "html[data-density='compact']";
}
"#;
        assert_eq!(lint_css_source("ui/allowed.css", allowed), Vec::new());

        let forbidden = r#"
html[data-density="compact"] .row {
    gap: 4px;
}
:root[data-density] .toolbar {
    padding: 4px;
}
html[data-theme="light"][data-density="compact"] .panel {
    gap: 2px;
}
html:not([data-density="comfortable"]) .item {
    padding: 2px;
}
@media (min-width: 600px) {
    .other:hover,
    HTML[DATA-DENSITY="compact"] .nested {
        gap: 2px;
    }
    :root[data-density="compact"] .nested-root {
        gap: 2px;
    }
}
"#;
        let issues = lint_css_source("ui/forbidden.css", forbidden);
        assert_eq!(
            issues.len(),
            6,
            "expected 6 removed host density diagnostics, got {issues:?}"
        );
        assert!(issues
            .iter()
            .all(|issue| issue.code == "css_removed_host_density"));
    }

    #[test]
    fn js_sink_scanner_flags_forbidden_sinks_and_ignores_comments_and_strings() {
        let safe = r#"
// Never call .innerHTML or eval() or new Function() or window.__TAURI__
const note = "avoid .outerHTML and export * from";
export function render(el) {
    el.textContent = note;
}
"#;
        let masked_safe = mask_js_source(safe);
        let mut safe_errors = Vec::new();
        scan_js_forbidden_sinks("ui/safe.js", &masked_safe.code_only, &mut safe_errors);
        assert!(safe_errors.is_empty(), "unexpected errors: {safe_errors:?}");

        let unsafe_code = r#"
export * from "./other.js";
el.innerHTML = "<b>x</b>";
el.outerHTML = "x";
el.insertAdjacentHTML("beforeend", "x");
frame.srcdoc = "<p>x</p>";
document.write("x");
eval("1+1");
const fnRef = new Function("return 1");
const api = window.__TAURI__;
"#;
        let masked_unsafe = mask_js_source(unsafe_code);
        let mut unsafe_errors = Vec::new();
        scan_js_forbidden_sinks("ui/bad.js", &masked_unsafe.code_only, &mut unsafe_errors);
        assert!(unsafe_errors.len() >= 9);
        assert!(unsafe_errors
            .iter()
            .any(|diag| diag.code == "js_forbidden_wildcard_export"));
    }

    #[test]
    fn unsafe_dom_assert_scanner_rejects_raw_nodes_and_allows_primitive_projections() {
        let safe_test = r#"
// assert.equal(doc.querySelector(".ignored"), null);
assert.equal(doc.querySelector(".card") === null, true);
assert.strictEqual(doc.querySelector(".card") !== null, true);
assert.strictEqual(doc.querySelector(".card")?.textContent, "Hello");
assert.equal(doc.getElementById("root")?.getAttribute("role"), "region");
assert.equal(doc.querySelector(".card")?.dataset.mode, "view");
assert.ok(!doc.querySelector(".missing"));
"#;
        let masked_safe = mask_js_source(safe_test);
        let mut safe_errors = Vec::new();
        scan_unsafe_dom_assertions(
            "tests/safe.test.mjs",
            &masked_safe.code_only,
            &mut safe_errors,
        );
        assert!(safe_errors.is_empty(), "unexpected errors: {safe_errors:?}");

        let unsafe_test = r#"
import assert from "node:assert/strict";
assert.equal(doc.querySelector(".a, .b"), null);
assert.strictEqual(doc.getElementById("x"), null);
assert.deepStrictEqual(doc.activeElement, btn);
assert.deepEqual(el.parentNode, root);
assert.equal(root.firstChild, child);
assert.equal(root.children[0], child);
"#;
        let masked_unsafe = mask_js_source(unsafe_test);
        let mut unsafe_errors = Vec::new();
        scan_unsafe_dom_assertions(
            "tests/bad.test.mjs",
            &masked_unsafe.code_only,
            &mut unsafe_errors,
        );
        let lines: Vec<Option<usize>> = unsafe_errors.iter().map(|diag| diag.line).collect();
        assert_eq!(
            lines,
            vec![Some(3), Some(4), Some(5), Some(6), Some(7), Some(8)]
        );
        assert!(unsafe_errors
            .iter()
            .all(|diag| diag.code == "hygiene_unsafe_dom_assert"));
    }

    #[test]
    fn cycle_detector_reports_direct_and_indirect_es_module_cycles() {
        let mut graph: BTreeMap<String, BTreeSet<String>> = BTreeMap::new();
        graph.insert("ui/a.js".to_owned(), BTreeSet::from(["ui/b.js".to_owned()]));
        graph.insert("ui/b.js".to_owned(), BTreeSet::from(["ui/a.js".to_owned()]));
        let mut errors = Vec::new();
        detect_js_import_cycles(&graph, &mut errors);
        assert_eq!(errors.len(), 1);
        assert_eq!(errors[0].code, "js_circular_import");
    }
}
