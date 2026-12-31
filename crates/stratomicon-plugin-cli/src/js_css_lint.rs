// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Static CSS, ES-module JavaScript, import-cycle, repository hygiene, and ADR-0001 `vendor/`
//! manifest verification linters for `strat-plugin check`.

use std::collections::{BTreeMap, BTreeSet};
use std::fs::{self, Metadata, OpenOptions};
use std::io::{ErrorKind, Read};
#[cfg(unix)]
use std::os::unix::fs::{MetadataExt, OpenOptionsExt};
#[cfg(windows)]
use std::os::windows::fs::{MetadataExt, OpenOptionsExt};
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

/// Linux/Android `ELOOP` errno returned when `O_NOFOLLOW` encounters a symbolic link.
#[cfg(any(target_os = "linux", target_os = "android"))]
const UNIX_ERRNO_ELOOP: i32 = 40;

/// Linux/Android `O_NOFOLLOW | O_NONBLOCK` flags for `arm`/`aarch64`.
#[cfg(all(
    any(target_os = "linux", target_os = "android"),
    any(target_arch = "arm", target_arch = "aarch64")
))]
const UNIX_OPEN_NOFOLLOW_NONBLOCK: i32 = 0x8000 | 0x800;

/// Linux/Android `O_NOFOLLOW | O_NONBLOCK` flags for `x86`/`x86_64`.
#[cfg(all(
    any(target_os = "linux", target_os = "android"),
    any(target_arch = "x86", target_arch = "x86_64")
))]
const UNIX_OPEN_NOFOLLOW_NONBLOCK: i32 = 0x2_0000 | 0x800;

/// Fallback Unix custom open flags when architecture-specific flag values are unknown.
#[cfg(all(
    unix,
    not(all(
        any(target_os = "linux", target_os = "android"),
        any(
            target_arch = "arm",
            target_arch = "aarch64",
            target_arch = "x86",
            target_arch = "x86_64"
        )
    ))
))]
const UNIX_OPEN_NOFOLLOW_NONBLOCK: i32 = 0;

/// Windows `FILE_FLAG_OPEN_REPARSE_POINT` flag opening reparse points without dereferencing.
#[cfg(windows)]
const WINDOWS_FILE_FLAG_OPEN_REPARSE_POINT: u32 = 0x0020_0000;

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
    bracket_depth: usize,
    current_property: String,
    errors: Vec<LintDiagnostic>,
    in_property_value: bool,
    line: usize,
    next_delim_cache: Option<(usize, bool)>,
    paren_depth: usize,
    relative_path: &'a str,
}

impl<'a> CssScanState<'a> {
    /// Creates an initial CSS scan state for `relative_path`.
    const fn new(relative_path: &'a str) -> Self {
        Self {
            brace_depth: 0,
            bracket_depth: 0,
            current_property: String::new(),
            errors: Vec::new(),
            in_property_value: false,
            line: 1,
            next_delim_cache: None,
            paren_depth: 0,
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

/// Platform file identity pinning `(dev, ino)` on Unix and `(creation_time, file_size,
/// last_write_time)` on Windows across `symlink_metadata` and `open`.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
struct RegularFileIdentity {
    #[cfg(unix)]
    dev: u64,
    #[cfg(unix)]
    ino: u64,
    #[cfg(windows)]
    creation_time: u64,
    #[cfg(windows)]
    file_size: u64,
    #[cfg(windows)]
    last_write_time: u64,
}

impl RegularFileIdentity {
    /// Captures a file identity snapshot from verified [`Metadata`].
    #[must_use]
    fn from_metadata(metadata: &Metadata) -> Self {
        #[cfg(unix)]
        {
            Self {
                dev: metadata.dev(),
                ino: metadata.ino(),
            }
        }
        #[cfg(windows)]
        {
            Self {
                creation_time: metadata.creation_time(),
                file_size: metadata.file_size(),
                last_write_time: metadata.last_write_time(),
            }
        }
        #[cfg(not(any(unix, windows)))]
        {
            let _ = metadata;
            Self {}
        }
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
        if byte == b'(' {
            state.paren_depth += 1;
            index += 1;
            continue;
        }
        if byte == b')' {
            state.paren_depth = state.paren_depth.saturating_sub(1);
            index += 1;
            continue;
        }
        if byte == b'[' {
            state.bracket_depth += 1;
            index += 1;
            continue;
        }
        if byte == b']' {
            state.bracket_depth = state.bracket_depth.saturating_sub(1);
            index += 1;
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
        if byte == b':'
            && state.brace_depth > 0
            && !state.in_property_value
            && state.paren_depth == 0
            && state.bracket_depth == 0
        {
            if !state.current_property.is_empty()
                && bytes.get(index + 1) != Some(&b':')
                && !is_next_css_delimiter_open_brace(bytes, index + 1, &mut state)
            {
                state.in_property_value = true;
                index += 1;
                check_z_index_declaration(bytes, index, &mut state);
                continue;
            }
            state.current_property.clear();
            index += 1;
            continue;
        }
        if state.brace_depth > 0 && !state.in_property_value {
            if state.paren_depth == 0
                && state.bracket_depth == 0
                && (byte.is_ascii_alphanumeric() || byte == b'-' || byte == b'_')
            {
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
        scan_js_forbidden_sinks(relative_path, &masked, &mut outcome.errors);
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

/// Checks whether a `z-index` property value uses `calc(...)` or parses to an integer exceeding
/// `MAX_PLUGIN_CSS_Z_INDEX`, skipping leading whitespace and block comments.
fn check_z_index_declaration(bytes: &[u8], value_start: usize, state: &mut CssScanState<'_>) {
    if state.current_property != "z-index" {
        return;
    }
    let cursor = skip_css_ws_and_comments(bytes, value_start);
    if declaration_value_contains_calc(bytes, cursor) {
        state.push_error(
            "css_z_index_exceeded",
            format!(
                "Plugin CSS `z-index` must not use `calc(...)`; use a static integer <= {MAX_PLUGIN_CSS_Z_INDEX}."
            ),
        );
        return;
    }

    let mut pos = cursor;
    let num_start = pos;
    let is_negative = bytes.get(pos) == Some(&b'-');
    if pos < bytes.len() && matches!(bytes[pos], b'+' | b'-') {
        pos += 1;
    }
    let digits_start = pos;
    while pos < bytes.len() && bytes[pos].is_ascii_digit() {
        pos += 1;
    }
    if pos == digits_start {
        return;
    }
    if bytes.get(pos).is_some_and(|&next| {
        !(next.is_ascii_whitespace() || matches!(next, b';' | b'}' | b'!' | b'/'))
    }) {
        return;
    }
    let Ok(token) = std::str::from_utf8(&bytes[num_start..pos]) else {
        return;
    };
    match token.parse::<i64>() {
        Ok(value) if value > MAX_PLUGIN_CSS_Z_INDEX => {
            state.push_error(
                "css_z_index_exceeded",
                format!(
                    "Plugin CSS `z-index: {value}` exceeds maximum allowed value ({MAX_PLUGIN_CSS_Z_INDEX})."
                ),
            );
        }
        Err(_) if !is_negative => {
            state.push_error(
                "css_z_index_exceeded",
                format!(
                    "Plugin CSS `z-index` integer exceeds maximum allowed value ({MAX_PLUGIN_CSS_Z_INDEX})."
                ),
            );
        }
        _ => {}
    }
}

/// Returns true when the CSS declaration value starting at `start` (up to `;` or `}`) calls `calc(`.
fn declaration_value_contains_calc(bytes: &[u8], start: usize) -> bool {
    let mut cursor = start;
    while cursor < bytes.len() {
        let byte = bytes[cursor];
        if byte == b'/' && bytes.get(cursor + 1) == Some(&b'*') {
            let mut ignored_line = 0;
            cursor = skip_block_comment(bytes, cursor + 2, &mut ignored_line);
            continue;
        }
        if byte == b'"' || byte == b'\'' {
            let mut ignored_line = 0;
            cursor = skip_quoted_string(bytes, cursor, byte, &mut ignored_line);
            continue;
        }
        if matches!(byte, b';' | b'}' | b'{') {
            return false;
        }
        let boundary_before = cursor == start
            || !bytes[cursor - 1].is_ascii_alphanumeric()
                && bytes[cursor - 1] != b'-'
                && bytes[cursor - 1] != b'_';
        if boundary_before
            && bytes
                .get(cursor..cursor + 5)
                .is_some_and(|slice| slice.eq_ignore_ascii_case(b"calc("))
        {
            return true;
        }
        cursor += 1;
    }
    false
}

/// Returns true when the next top-level CSS delimiter after `start` (skipping comments, quoted
/// strings, and `(...)`/`[...]` groups) is `{`, distinguishing nested/media selectors such as
/// `@media { #abc:hover {} }` from property declarations in amortized `O(1)` time.
fn is_next_css_delimiter_open_brace(
    bytes: &[u8],
    start: usize,
    state: &mut CssScanState<'_>,
) -> bool {
    if let Some((cached_offset, is_open_brace)) = state.next_delim_cache {
        if start <= cached_offset {
            return is_open_brace;
        }
    }
    let mut cursor = start;
    let mut paren_depth: usize = 0;
    let mut bracket_depth: usize = 0;
    let mut ignored_line: usize = 0;

    while cursor < bytes.len() {
        let byte = bytes[cursor];
        if byte == b'/' && bytes.get(cursor + 1) == Some(&b'*') {
            cursor = skip_block_comment(bytes, cursor + 2, &mut ignored_line);
            continue;
        }
        if byte == b'"' || byte == b'\'' {
            cursor = skip_quoted_string(bytes, cursor, byte, &mut ignored_line);
            continue;
        }
        match byte {
            b'(' => paren_depth += 1,
            b')' => paren_depth = paren_depth.saturating_sub(1),
            b'[' => bracket_depth += 1,
            b']' => bracket_depth = bracket_depth.saturating_sub(1),
            b'{' if paren_depth == 0 && bracket_depth == 0 => {
                state.next_delim_cache = Some((cursor, true));
                return true;
            }
            b';' | b'}' if paren_depth == 0 && bracket_depth == 0 => {
                state.next_delim_cache = Some((cursor, false));
                return false;
            }
            _ => {}
        }
        cursor += 1;
    }
    state.next_delim_cache = Some((bytes.len(), false));
    false
}

/// Skips ASCII whitespace and `/* ... */` block comments starting at `start`.
fn skip_css_ws_and_comments(bytes: &[u8], mut cursor: usize) -> usize {
    let mut ignored_line: usize = 0;
    loop {
        while cursor < bytes.len() && bytes[cursor].is_ascii_whitespace() {
            cursor += 1;
        }
        if bytes.get(cursor) == Some(&b'/') && bytes.get(cursor + 1) == Some(&b'*') {
            cursor = skip_block_comment(bytes, cursor + 2, &mut ignored_line);
            continue;
        }
        return cursor;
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

/// Masks JavaScript comments, string/regex literals, and template text chunks in one pass while
/// preserving exact byte indices, newline positions, and code inside template `${...}` expressions.
fn mask_js_source(source: &str) -> MaskedJsSource {
    let bytes = source.as_bytes();
    let len = bytes.len();
    let mut code_only = Vec::with_capacity(len);
    let mut comments_stripped = Vec::with_capacity(len);
    let mut template_brace_depths: Vec<usize> = Vec::new();
    let mut prev_token_allows_regex = true;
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
        if byte == b'/' && prev_token_allows_regex {
            index = scan_js_regex_literal(bytes, index, &mut code_only, &mut comments_stripped);
            prev_token_allows_regex = false;
            continue;
        }
        if byte == b'"' || byte == b'\'' {
            index =
                scan_js_quoted_literal(bytes, index, byte, &mut code_only, &mut comments_stripped);
            prev_token_allows_regex = false;
            continue;
        }
        if byte == b'`' {
            code_only.push(b' ');
            comments_stripped.push(b'`');
            index += 1;
            let (next_idx, entered_expr) =
                scan_js_template_segment(bytes, index, &mut code_only, &mut comments_stripped);
            index = next_idx;
            if entered_expr {
                template_brace_depths.push(0);
                prev_token_allows_regex = true;
            } else {
                prev_token_allows_regex = false;
            }
            continue;
        }
        if byte == b'{' {
            if let Some(depth) = template_brace_depths.last_mut() {
                *depth += 1;
            }
            code_only.push(b'{');
            comments_stripped.push(b'{');
            prev_token_allows_regex = true;
            index += 1;
            continue;
        }
        if byte == b'}' {
            if let Some(depth) = template_brace_depths.last_mut() {
                if *depth == 0 {
                    template_brace_depths.pop();
                    code_only.push(b' ');
                    comments_stripped.push(b'}');
                    index += 1;
                    let (next_idx, entered_expr) = scan_js_template_segment(
                        bytes,
                        index,
                        &mut code_only,
                        &mut comments_stripped,
                    );
                    index = next_idx;
                    if entered_expr {
                        template_brace_depths.push(0);
                        prev_token_allows_regex = true;
                    } else {
                        prev_token_allows_regex = false;
                    }
                    continue;
                }
                *depth -= 1;
            }
            code_only.push(b'}');
            comments_stripped.push(b'}');
            prev_token_allows_regex = true;
            index += 1;
            continue;
        }
        if is_js_ident_byte(byte) {
            let word_start = index;
            while index < len && is_js_ident_byte(bytes[index]) {
                code_only.push(bytes[index]);
                comments_stripped.push(bytes[index]);
                index += 1;
            }
            prev_token_allows_regex = is_regex_preceding_keyword(&bytes[word_start..index]);
            continue;
        }
        code_only.push(byte);
        comments_stripped.push(byte);
        if !byte.is_ascii_whitespace() {
            prev_token_allows_regex = !matches!(byte, b')' | b']');
        }
        index += 1;
    }

    MaskedJsSource {
        code_only: String::from_utf8(code_only).unwrap_or_default(),
        comments_stripped: String::from_utf8(comments_stripped).unwrap_or_default(),
    }
}

/// Returns true when a JS keyword may immediately precede a regex literal (`/re/`).
fn is_regex_preceding_keyword(word: &[u8]) -> bool {
    matches!(
        word,
        b"await"
            | b"case"
            | b"delete"
            | b"do"
            | b"else"
            | b"in"
            | b"instanceof"
            | b"new"
            | b"of"
            | b"return"
            | b"throw"
            | b"typeof"
            | b"void"
            | b"yield"
    )
}

/// Masks a single- or double-quoted JS string literal starting at `start`.
fn scan_js_quoted_literal(
    bytes: &[u8],
    start: usize,
    quote: u8,
    code_only: &mut Vec<u8>,
    comments_stripped: &mut Vec<u8>,
) -> usize {
    code_only.push(b' ');
    comments_stripped.push(quote);
    let mut index = start + 1;
    let mut escaped = false;
    while index < bytes.len() {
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
    index
}

/// Masks a JS regex literal `/pattern/flags` starting at `start`, handling `[...]` character
/// classes and `\/` escapes so quotes or `/*` inside regexes never desync masking.
fn scan_js_regex_literal(
    bytes: &[u8],
    start: usize,
    code_only: &mut Vec<u8>,
    comments_stripped: &mut Vec<u8>,
) -> usize {
    code_only.push(b' ');
    comments_stripped.push(b'/');
    let mut index = start + 1;
    let mut escaped = false;
    let mut in_char_class = false;

    while index < bytes.len() {
        let ch = bytes[index];
        if ch == b'\n' || ch == b'\r' {
            break;
        }
        code_only.push(b' ');
        index += 1;
        if escaped {
            comments_stripped.push(b' ');
            escaped = false;
            continue;
        }
        if ch == b'\\' {
            comments_stripped.push(b' ');
            escaped = true;
            continue;
        }
        if ch == b'[' {
            comments_stripped.push(b' ');
            in_char_class = true;
            continue;
        }
        if ch == b']' {
            comments_stripped.push(b' ');
            in_char_class = false;
            continue;
        }
        if ch == b'/' && !in_char_class {
            comments_stripped.push(b'/');
            while index < bytes.len() && bytes[index].is_ascii_alphabetic() {
                comments_stripped.push(bytes[index]);
                code_only.push(b' ');
                index += 1;
            }
            break;
        }
        comments_stripped.push(b' ');
    }
    index
}

/// Scans template literal raw text starting at `start`, returning `(next_index, entered_interpolation)`
/// where `entered_interpolation == true` means `${` was consumed and expression code follows.
fn scan_js_template_segment(
    bytes: &[u8],
    start: usize,
    code_only: &mut Vec<u8>,
    comments_stripped: &mut Vec<u8>,
) -> (usize, bool) {
    let mut index = start;
    let mut escaped = false;
    while index < bytes.len() {
        let ch = bytes[index];
        if escaped {
            escaped = false;
            comments_stripped.push(ch);
            code_only.push(if ch == b'\n' { b'\n' } else { b' ' });
            index += 1;
            continue;
        }
        if ch == b'\\' {
            escaped = true;
            comments_stripped.push(ch);
            code_only.push(b' ');
            index += 1;
            continue;
        }
        if ch == b'`' {
            comments_stripped.push(b'`');
            code_only.push(b' ');
            return (index + 1, false);
        }
        if ch == b'$' && bytes.get(index + 1) == Some(&b'{') {
            comments_stripped.extend_from_slice(b"${");
            code_only.extend_from_slice(b"  ");
            return (index + 2, true);
        }
        comments_stripped.push(ch);
        code_only.push(if ch == b'\n' { b'\n' } else { b' ' });
        index += 1;
    }
    (index, false)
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

/// Returns `Some(name)` when `bytes[offset..]` begins a hardcoded CSS color function
/// (`rgb(`, `rgba(`, `hsl(`, `hsla(`, `oklch(`, `oklab(`, `hwb(`, `lab(`, `lch(`, or `color(`).
fn matches_css_color_function(bytes: &[u8], offset: usize) -> Option<&'static str> {
    if offset > 0 {
        let prev = bytes[offset - 1];
        if prev.is_ascii_alphanumeric() || prev == b'-' || prev == b'_' {
            return None;
        }
    }
    for name in [
        "rgba", "rgb", "hsla", "hsl", "oklch", "oklab", "hwb", "lab", "lch", "color",
    ] {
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

/// Reads at most `max_bytes` from a verified non-symlink regular file into a byte vector using
/// platform no-follow/non-blocking open flags (`O_NOFOLLOW | O_NONBLOCK` on Linux/Android,
/// `FILE_FLAG_OPEN_REPARSE_POINT` on Windows) plus post-open `is_file()` and identity checks.
pub(crate) fn read_bounded_regular_bytes(path: &Path, max_bytes: usize) -> Result<Vec<u8>, String> {
    let link_meta = fs::symlink_metadata(path)
        .map_err(|error| format!("Cannot read file metadata: {error}"))?;
    if is_symlink_or_reparse(&link_meta) || !link_meta.is_file() {
        return Err("File must be a regular non-symlink file.".to_owned());
    }
    let link_identity = RegularFileIdentity::from_metadata(&link_meta);
    let declared_len = usize::try_from(link_meta.len()).unwrap_or(usize::MAX);
    if declared_len > max_bytes {
        return Err(format!(
            "File exceeds maximum allowed size ({max_bytes} bytes)."
        ));
    }

    let mut options = OpenOptions::new();
    options.read(true);
    #[cfg(unix)]
    if UNIX_OPEN_NOFOLLOW_NONBLOCK != 0 {
        options.custom_flags(UNIX_OPEN_NOFOLLOW_NONBLOCK);
    }
    #[cfg(windows)]
    options.custom_flags(WINDOWS_FILE_FLAG_OPEN_REPARSE_POINT);

    let file = options.open(path).map_err(|error| {
        #[cfg(any(target_os = "linux", target_os = "android"))]
        if error.raw_os_error() == Some(UNIX_ERRNO_ELOOP) {
            return "File must be a regular non-symlink file.".to_owned();
        }
        format!("Cannot open file: {error}")
    })?;
    let open_meta = file
        .metadata()
        .map_err(|error| format!("Cannot inspect opened file metadata: {error}"))?;
    if is_symlink_or_reparse(&open_meta) || !open_meta.is_file() {
        return Err("File must be a regular non-symlink file.".to_owned());
    }
    if RegularFileIdentity::from_metadata(&open_meta) != link_identity {
        return Err("File identity changed during open; refusing to read.".to_owned());
    }
    let open_len = usize::try_from(open_meta.len()).unwrap_or(usize::MAX);
    if open_len > max_bytes {
        return Err(format!(
            "File exceeds maximum allowed size ({max_bytes} bytes)."
        ));
    }

    let mut bytes = Vec::with_capacity(open_len.min(64 * 1024));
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

/// Reads at most `max_bytes` from a verified non-symlink regular file into a byte vector.
fn read_bounded_bytes(path: &Path, max_bytes: usize) -> Result<Vec<u8>, String> {
    read_bounded_regular_bytes(path, max_bytes)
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

/// Scans masked JavaScript (`code_only` + aligned `comments_stripped`) for forbidden DOM sinks,
/// computed bracket sinks, dynamic code execution, string-arg timers, `javascript:` URLs,
/// forbidden browser storage/network APIs, raw `console.*`, barrel re-exports, and Tauri globals.
fn scan_js_forbidden_sinks(
    relative_path: &str,
    masked: &MaskedJsSource,
    errors: &mut Vec<LintDiagnostic>,
) {
    let code = masked.code_only.as_bytes();
    let raw = masked.comments_stripped.as_bytes();
    let len = code.len();
    let mut line: usize = 1;
    let mut index: usize = 0;

    while index < len {
        let byte = code[index];
        if byte == b'\n' {
            line += 1;
            index += 1;
            continue;
        }
        if matches!(raw.get(index), Some(b'"' | b'\'' | b'`')) && byte == b' ' {
            if let Some(next_pos) =
                scan_string_for_javascript_url(raw, index, relative_path, &mut line, errors)
            {
                index = next_pos;
                continue;
            }
        }

        if byte == b'.' {
            let member_start = skip_ascii_ws(code, index + 1);
            check_dot_member_sink(code, raw, member_start, line, relative_path, errors);
            index += 1;
            continue;
        }
        if byte == b'[' {
            check_bracket_member_sink(code, raw, index, line, relative_path, errors);
            index += 1;
            continue;
        }
        if is_word_at(code, index, b"export") && matches_barrel_export_at(code, index) {
            push_js_lint_error(
                errors,
                "js_forbidden_wildcard_export",
                line,
                "Forbidden wildcard re-export `export * from`.",
                relative_path,
            );
            index += 6;
            continue;
        }
        if is_word_at(code, index, b"document") && is_bare_or_global_access(code, index) {
            check_document_member_sink(code, raw, index + 8, line, relative_path, errors);
            index += 8;
            continue;
        }
        if is_word_at(code, index, b"console") && is_bare_or_global_access(code, index) {
            check_console_member_sink(code, raw, index + 7, line, relative_path, errors);
            index += 7;
            continue;
        }
        if is_word_at(code, index, b"eval")
            && is_bare_or_global_access(code, index)
            && follows_with_open_paren(code, index + 4)
        {
            push_js_lint_error(
                errors,
                "js_forbidden_eval",
                line,
                "Forbidden dynamic code execution `eval()`.",
                relative_path,
            );
            index += 4;
            continue;
        }
        if is_word_at(code, index, b"new") {
            if let Some(after_fn) = match_new_function_end(code, index + 3) {
                push_js_lint_error(
                    errors,
                    "js_forbidden_new_function",
                    line,
                    "Forbidden dynamic code execution `new Function`.",
                    relative_path,
                );
                line += count_newlines(&code[index..after_fn]);
                index = after_fn;
                continue;
            }
        }
        if is_word_at(code, index, b"Function")
            && is_bare_or_global_access(code, index)
            && follows_with_open_paren(code, index + 8)
        {
            push_js_lint_error(
                errors,
                "js_forbidden_new_function",
                line,
                "Forbidden dynamic code execution `Function()`.",
                relative_path,
            );
            index += 8;
            continue;
        }
        if (is_word_at(code, index, b"setTimeout") || is_word_at(code, index, b"setInterval"))
            && is_bare_or_global_access(code, index)
        {
            let kw_len = if is_word_at(code, index, b"setTimeout") {
                10
            } else {
                11
            };
            if matches_string_first_call_arg(code, raw, index + kw_len) {
                push_js_lint_error(
                    errors,
                    "js_forbidden_timer_string",
                    line,
                    "Forbidden dynamic code execution via string argument to `setTimeout`/`setInterval`.",
                    relative_path,
                );
            }
            index += kw_len;
            continue;
        }
        if (is_word_at(code, index, b"localStorage")
            || is_word_at(code, index, b"sessionStorage")
            || is_word_at(code, index, b"XMLHttpRequest")
            || is_word_at(code, index, b"WebSocket"))
            && is_bare_or_global_access(code, index)
        {
            let api_name = read_ident_token_at(code, index);
            push_js_lint_error(
                errors,
                "js_forbidden_browser_api",
                line,
                &format!("Forbidden browser storage or network API `{api_name}`."),
                relative_path,
            );
            index += api_name.len();
            continue;
        }
        if is_word_at(code, index, b"fetch")
            && is_bare_or_global_access(code, index)
            && follows_with_open_paren(code, index + 5)
        {
            push_js_lint_error(
                errors,
                "js_forbidden_browser_api",
                line,
                "Forbidden browser network API `fetch()`.",
                relative_path,
            );
            index += 5;
            continue;
        }
        if is_word_at(code, index, b"__TAURI__") || is_word_at(code, index, b"__TAURI_INTERNALS__")
        {
            push_js_lint_error(
                errors,
                "js_forbidden_tauri_global",
                line,
                "Direct Tauri global access is forbidden in plugins.",
                relative_path,
            );
            index += 9;
            continue;
        }
        index += 1;
    }
}

/// Emits one JS lint diagnostic at `line`.
fn push_js_lint_error(
    errors: &mut Vec<LintDiagnostic>,
    code: &'static str,
    line: usize,
    message: &str,
    relative_path: &str,
) {
    errors.push(LintDiagnostic {
        code,
        line: Some(line),
        message: message.to_owned(),
        path: relative_path.to_owned(),
    });
}

/// Counts LF bytes in `slice`.
fn count_newlines(slice: &[u8]) -> usize {
    let mut newlines = 0usize;
    for &byte in slice {
        if byte == b'\n' {
            newlines += 1;
        }
    }
    newlines
}

/// Skips ASCII whitespace starting at `offset`.
fn skip_ascii_ws(bytes: &[u8], mut offset: usize) -> usize {
    while offset < bytes.len() && bytes[offset].is_ascii_whitespace() {
        offset += 1;
    }
    offset
}

/// Reads the ASCII identifier token starting at `offset`.
fn read_ident_token_at(bytes: &[u8], offset: usize) -> &str {
    let mut end = offset;
    while end < bytes.len() && is_js_ident_byte(bytes[end]) {
        end += 1;
    }
    std::str::from_utf8(&bytes[offset..end]).unwrap_or_default()
}

/// Returns true when `code[offset..]` is a bare global identifier or accessed directly off
/// `window`, `globalThis`, or `self` (not a method declaration `function foo` or arbitrary `.foo`).
fn is_bare_or_global_access(code: &[u8], offset: usize) -> bool {
    let mut cursor = offset;
    while cursor > 0 && code[cursor - 1].is_ascii_whitespace() {
        cursor -= 1;
    }
    if cursor == 0 {
        return true;
    }
    let prev = code[cursor - 1];
    if prev == b'.' {
        let mut before_dot = cursor - 1;
        if before_dot > 0 && code[before_dot - 1] == b'?' {
            before_dot -= 1;
        }
        while before_dot > 0 && code[before_dot - 1].is_ascii_whitespace() {
            before_dot -= 1;
        }
        let ident_end = before_dot;
        while before_dot > 0 && is_js_ident_byte(code[before_dot - 1]) {
            before_dot -= 1;
        }
        let receiver = &code[before_dot..ident_end];
        if !matches!(receiver, b"window" | b"globalThis" | b"self") {
            return false;
        }
        let mut before_receiver = before_dot;
        while before_receiver > 0 && code[before_receiver - 1].is_ascii_whitespace() {
            before_receiver -= 1;
        }
        return before_receiver == 0 || code[before_receiver - 1] != b'.';
    }
    if is_js_ident_byte(prev) {
        let ident_end = cursor;
        while cursor > 0 && is_js_ident_byte(code[cursor - 1]) {
            cursor -= 1;
        }
        if &code[cursor..ident_end] == b"function" {
            return false;
        }
    }
    true
}

/// Checks `.member` sinks starting at `member_start` (after skipping optional whitespace/newlines).
fn check_dot_member_sink(
    code: &[u8],
    raw: &[u8],
    member_start: usize,
    line: usize,
    relative_path: &str,
    errors: &mut Vec<LintDiagnostic>,
) {
    if is_member_at(code, member_start, b"innerHTML") {
        push_js_lint_error(
            errors,
            "js_forbidden_dom_sink",
            line,
            "Forbidden DOM sink `.innerHTML`.",
            relative_path,
        );
    } else if is_member_at(code, member_start, b"outerHTML") {
        push_js_lint_error(
            errors,
            "js_forbidden_dom_sink",
            line,
            "Forbidden DOM sink `.outerHTML`.",
            relative_path,
        );
    } else if is_member_at(code, member_start, b"insertAdjacentHTML") {
        push_js_lint_error(
            errors,
            "js_forbidden_dom_sink",
            line,
            "Forbidden DOM sink `.insertAdjacentHTML`.",
            relative_path,
        );
    } else if is_member_at(code, member_start, b"srcdoc")
        && matches_assignment_equals(code, member_start + 6)
    {
        push_js_lint_error(
            errors,
            "js_forbidden_dom_sink",
            line,
            "Forbidden iframe `.srcdoc` assignment.",
            relative_path,
        );
    } else if is_member_at(code, member_start, b"createContextualFragment")
        && follows_with_open_paren(code, member_start + 24)
    {
        push_js_lint_error(
            errors,
            "js_forbidden_dom_sink",
            line,
            "Forbidden DOM sink `.createContextualFragment()`.",
            relative_path,
        );
    } else if is_member_at(code, member_start, b"parseFromString")
        && matches_dom_parser_html_call(code, raw, member_start + 15)
    {
        push_js_lint_error(
            errors,
            "js_forbidden_dom_sink",
            line,
            "Forbidden HTML parsing via `DOMParser.parseFromString(..., \"text/html\")`.",
            relative_path,
        );
    }
}

/// Checks computed bracket property sinks (`el["innerHTML"]`, `document["write"]`, etc.).
fn check_bracket_member_sink(
    code: &[u8],
    raw: &[u8],
    bracket_offset: usize,
    line: usize,
    relative_path: &str,
    errors: &mut Vec<LintDiagnostic>,
) {
    let Some((prop_name, after_bracket)) = read_bracket_string_key(code, raw, bracket_offset)
    else {
        return;
    };
    match prop_name.as_str() {
        "innerHTML" | "outerHTML" | "insertAdjacentHTML" => {
            push_js_lint_error(
                errors,
                "js_forbidden_dom_sink",
                line,
                &format!("Forbidden computed DOM sink `[\"{prop_name}\"]`."),
                relative_path,
            );
        }
        "createContextualFragment" if follows_with_open_paren(code, after_bracket) => {
            push_js_lint_error(
                errors,
                "js_forbidden_dom_sink",
                line,
                "Forbidden computed DOM sink `[\"createContextualFragment\"]`.",
                relative_path,
            );
        }
        "srcdoc" if matches_assignment_equals(code, after_bracket) => {
            push_js_lint_error(
                errors,
                "js_forbidden_dom_sink",
                line,
                "Forbidden computed iframe `[\"srcdoc\"]` assignment.",
                relative_path,
            );
        }
        "parseFromString" if matches_dom_parser_html_call(code, raw, after_bracket) => {
            push_js_lint_error(
                errors,
                "js_forbidden_dom_sink",
                line,
                "Forbidden HTML parsing via `parseFromString(..., \"text/html\")`.",
                relative_path,
            );
        }
        "__TAURI__" | "__TAURI_INTERNALS__" => {
            push_js_lint_error(
                errors,
                "js_forbidden_tauri_global",
                line,
                "Direct Tauri global access is forbidden in plugins.",
                relative_path,
            );
        }
        "localStorage" | "sessionStorage" | "XMLHttpRequest" | "WebSocket" => {
            push_js_lint_error(
                errors,
                "js_forbidden_browser_api",
                line,
                &format!("Forbidden browser storage or network API `[\"{prop_name}\"]`."),
                relative_path,
            );
        }
        "eval" if follows_with_open_paren(code, after_bracket) => {
            push_js_lint_error(
                errors,
                "js_forbidden_eval",
                line,
                "Forbidden dynamic code execution `[\"eval\"]()`.",
                relative_path,
            );
        }
        "Function" if follows_with_open_paren(code, after_bracket) => {
            push_js_lint_error(
                errors,
                "js_forbidden_new_function",
                line,
                "Forbidden dynamic code execution `[\"Function\"]()`.",
                relative_path,
            );
        }
        _ => {}
    }
}

/// Checks `document.write`, `document.writeln`, `document.cookie`, and their bracket forms.
fn check_document_member_sink(
    code: &[u8],
    raw: &[u8],
    after_document: usize,
    line: usize,
    relative_path: &str,
    errors: &mut Vec<LintDiagnostic>,
) {
    let mut pos = skip_ascii_ws(code, after_document);
    if code.get(pos) == Some(&b'?') && code.get(pos + 1) == Some(&b'.') {
        pos += 1;
    }
    if code.get(pos) == Some(&b'.') {
        let member = skip_ascii_ws(code, pos + 1);
        if (is_member_at(code, member, b"writeln") && follows_with_open_paren(code, member + 7))
            || (is_member_at(code, member, b"write") && follows_with_open_paren(code, member + 5))
        {
            push_js_lint_error(
                errors,
                "js_forbidden_dom_sink",
                line,
                "Forbidden DOM sink `document.write`.",
                relative_path,
            );
        } else if is_member_at(code, member, b"cookie") {
            push_js_lint_error(
                errors,
                "js_forbidden_browser_api",
                line,
                "Forbidden browser storage API `document.cookie`.",
                relative_path,
            );
        }
        return;
    }
    if code.get(pos) == Some(&b'[') {
        if let Some((prop_name, _)) = read_bracket_string_key(code, raw, pos) {
            if matches!(prop_name.as_str(), "write" | "writeln") {
                push_js_lint_error(
                    errors,
                    "js_forbidden_dom_sink",
                    line,
                    "Forbidden computed DOM sink `document[\"write\"]`.",
                    relative_path,
                );
            } else if prop_name == "cookie" {
                push_js_lint_error(
                    errors,
                    "js_forbidden_browser_api",
                    line,
                    "Forbidden browser storage API `document[\"cookie\"]`.",
                    relative_path,
                );
            }
        }
    }
}

/// Checks raw `console.log`, `console.warn`, `console.error` (dot or bracket access).
fn check_console_member_sink(
    code: &[u8],
    raw: &[u8],
    after_console: usize,
    line: usize,
    relative_path: &str,
    errors: &mut Vec<LintDiagnostic>,
) {
    let mut pos = skip_ascii_ws(code, after_console);
    if code.get(pos) == Some(&b'?') && code.get(pos + 1) == Some(&b'.') {
        pos += 1;
    }
    let is_forbidden = if code.get(pos) == Some(&b'.') {
        let member = skip_ascii_ws(code, pos + 1);
        is_member_at(code, member, b"log")
            || is_member_at(code, member, b"warn")
            || is_member_at(code, member, b"error")
    } else {
        code.get(pos) == Some(&b'[')
            && read_bracket_string_key(code, raw, pos)
                .is_some_and(|(prop, _)| matches!(prop.as_str(), "log" | "warn" | "error"))
    };
    if is_forbidden {
        push_js_lint_error(
            errors,
            "js_forbidden_console",
            line,
            "Use `context.log` instead of raw `console.log`/`console.warn`/`console.error`.",
            relative_path,
        );
    }
}

/// Reads a static string or simple template literal key inside `[ ... ]` starting at `[`.
fn read_bracket_string_key(
    code: &[u8],
    raw: &[u8],
    bracket_offset: usize,
) -> Option<(String, usize)> {
    let inner = skip_ascii_ws(raw, bracket_offset + 1);
    let (decoded, after_lit) = read_static_js_string_or_template(raw, inner)?;
    let close_pos = skip_ascii_ws(code, after_lit);
    if code.get(close_pos) != Some(&b']') {
        return None;
    }
    Some((decoded, close_pos + 1))
}

/// Reads a static `'...'`, `"..."`, or interpolation-free `` `...` `` string from `raw` at `offset`.
fn read_static_js_string_or_template(raw: &[u8], offset: usize) -> Option<(String, usize)> {
    let quote = *raw.get(offset)?;
    if !matches!(quote, b'"' | b'\'' | b'`') {
        return None;
    }
    let mut cursor = offset + 1;
    let mut value = Vec::new();
    while cursor < raw.len() {
        let ch = raw[cursor];
        if quote != b'`' && (ch == b'\n' || ch == b'\r') {
            return None;
        }
        if ch == b'\\' {
            let escaped = *raw.get(cursor + 1)?;
            value.push(escaped);
            cursor += 2;
            continue;
        }
        if quote == b'`' && ch == b'$' && raw.get(cursor + 1) == Some(&b'{') {
            return None;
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

/// Returns true when a call following `after_callee` passes a string or template literal as its
/// first argument (catching `setTimeout("...", 0)` and `setInterval('...', 100)`).
fn matches_string_first_call_arg(code: &[u8], raw: &[u8], after_callee: usize) -> bool {
    let paren = skip_ascii_ws(code, after_callee);
    if code.get(paren) != Some(&b'(') {
        return false;
    }
    let arg_start = skip_ascii_ws(raw, paren + 1);
    matches!(raw.get(arg_start), Some(b'"' | b'\'' | b'`'))
}

/// Returns true when a `parseFromString(...)` call passes `"text/html"` as its second argument.
fn matches_dom_parser_html_call(code: &[u8], raw: &[u8], after_method: usize) -> bool {
    let paren = skip_ascii_ws(code, after_method);
    if code.get(paren) != Some(&b'(') {
        return false;
    }
    let mut ignored_line: usize = 1;
    let comma_or_end = scan_first_call_argument(code, paren + 1, &mut ignored_line);
    if code.get(comma_or_end) != Some(&b',') {
        return false;
    }
    let second_arg = skip_ascii_ws(raw, comma_or_end + 1);
    let Some((mime, _)) = read_static_js_string_or_template(raw, second_arg) else {
        return false;
    };
    mime.trim().eq_ignore_ascii_case("text/html")
}

/// Inspects a string or template literal starting at `start` in `raw` for a leading `javascript:`
/// URL scheme, returning the byte index right after the literal text segment when scanned.
fn scan_string_for_javascript_url(
    raw: &[u8],
    start: usize,
    relative_path: &str,
    line: &mut usize,
    errors: &mut Vec<LintDiagnostic>,
) -> Option<usize> {
    let quote = *raw.get(start)?;
    if !matches!(quote, b'"' | b'\'' | b'`') {
        return None;
    }
    let start_line = *line;
    let mut cursor = start + 1;
    let mut escaped = false;
    let mut prefix_buf: Vec<u8> = Vec::with_capacity(16);

    while cursor < raw.len() {
        let ch = raw[cursor];
        if ch == b'\n' {
            *line += 1;
        }
        if escaped {
            escaped = false;
            if prefix_buf.len() < 16 {
                prefix_buf.push(ch);
            }
            cursor += 1;
            continue;
        }
        if ch == b'\\' {
            escaped = true;
            cursor += 1;
            continue;
        }
        if quote == b'`' && ch == b'$' && raw.get(cursor + 1) == Some(&b'{') {
            cursor += 2;
            break;
        }
        if ch == quote {
            cursor += 1;
            break;
        }
        if prefix_buf.len() < 16
            && (!prefix_buf.is_empty() || !ch.is_ascii_whitespace() && !ch.is_ascii_control())
        {
            prefix_buf.push(ch);
        }
        cursor += 1;
    }

    if prefix_buf.len() >= 11 && prefix_buf[..11].eq_ignore_ascii_case(b"javascript:") {
        push_js_lint_error(
            errors,
            "js_forbidden_javascript_url",
            start_line,
            "Forbidden `javascript:` URL literal.",
            relative_path,
        );
    }
    Some(cursor)
}

/// Returns true when `code[offset..]` matches `export * from` across optional whitespace/newlines.
fn matches_barrel_export_at(code: &[u8], offset: usize) -> bool {
    let after_export = skip_ascii_ws(code, offset + 6);
    if after_export == offset + 6 || code.get(after_export) != Some(&b'*') {
        return false;
    }
    let after_star = skip_ascii_ws(code, after_export + 1);
    is_word_at(code, after_star, b"from")
}

/// Returns the byte index immediately past `Function` when `code[offset..]` matches whitespace
/// followed by `Function`.
fn match_new_function_end(code: &[u8], offset: usize) -> Option<usize> {
    let after_ws = skip_ascii_ws(code, offset);
    if after_ws > offset && is_member_at(code, after_ws, b"Function") {
        Some(after_ws + 8)
    } else {
        None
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
    if (file_name.eq_ignore_ascii_case("config.nom")
        || file_name.eq_ignore_ascii_case("settings.nom"))
        && !relative_path.starts_with("rulesets/")
    {
        errors.push(LintDiagnostic {
            code: "hygiene_stray_config_nom",
            line: None,
            message: format!("Local `{file_name}` outside `rulesets/` must not be committed."),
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
        scan_js_forbidden_sinks("ui/safe.js", &masked_safe, &mut safe_errors);
        assert_eq!(safe_errors, Vec::new());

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
        scan_js_forbidden_sinks("ui/bad.js", &masked_unsafe, &mut unsafe_errors);
        assert!(unsafe_errors.len() >= 9);
        assert!(unsafe_errors
            .iter()
            .any(|diag| diag.code == "js_forbidden_wildcard_export"));
    }

    #[test]
    fn js_masking_and_sink_scanner_cover_template_expressions_regexes_brackets_and_browser_apis() {
        // 1. Regex literals with quotes and `/*` must not desync masking of following sinks.
        let regex_and_template = r#"
const quoteRegex = /['"`]/g;
const commentRegex = /\/\*/;
const nested = `hello ${el.innerHTML} and ${wrap({ x: `inner ${eval("1")}` })}`;
"#;
        let masked_rt = mask_js_source(regex_and_template);
        let mut rt_errors = Vec::new();
        scan_js_forbidden_sinks("ui/rt.js", &masked_rt, &mut rt_errors);
        let rt_codes: Vec<&str> = rt_errors.iter().map(|diag| diag.code).collect();
        assert!(
            rt_codes.contains(&"js_forbidden_dom_sink"),
            "template interpolation `${{el.innerHTML}}` must be flagged: {rt_errors:?}"
        );
        assert!(
            rt_codes.contains(&"js_forbidden_eval"),
            "nested template interpolation `${{eval(...)}}` must be flagged: {rt_errors:?}"
        );

        // 2. Whitespace/newlines after `.`, computed bracket access, bare Function(), timer strings,
        //    createContextualFragment, DOMParser HTML, javascript: URLs, browser APIs, console.*.
        let expanded_bad = r#"
el.
  innerHTML = "x";
el["outerHTML"] = "y";
document["write"]("z");
const f = Function("return 1");
setTimeout("alert(1)", 10);
setInterval('tick()', 50);
range.createContextualFragment("<b/>");
new DOMParser().parseFromString(raw, "text/html");
link.href = "javascript:void(0)";
localStorage.setItem("k", "v");
sessionStorage.getItem("k");
const c = document.cookie;
fetch("https://example.com");
new XMLHttpRequest();
new WebSocket("wss://example.com");
console.log("debug");
console.warn("warn");
console.error("err");
"#;
        let masked_bad = mask_js_source(expanded_bad);
        let mut bad_errors = Vec::new();
        scan_js_forbidden_sinks("ui/expanded.js", &masked_bad, &mut bad_errors);
        let bad_codes: Vec<&str> = bad_errors.iter().map(|diag| diag.code).collect();
        for expected in [
            "js_forbidden_dom_sink",
            "js_forbidden_new_function",
            "js_forbidden_timer_string",
            "js_forbidden_javascript_url",
            "js_forbidden_browser_api",
            "js_forbidden_console",
        ] {
            assert!(
                bad_codes.contains(&expected),
                "expected `{expected}` in {bad_errors:?}"
            );
        }
        assert!(
            bad_errors.len() >= 18,
            "expected all 18 expanded violations, got {}: {bad_errors:?}",
            bad_errors.len()
        );

        // 3. Legitimate callbacks, regexes, XML DOMParser, and non-global `.fetch()` stay clean.
        let safe_patterns = r#"
const re = /['"`]\/\*/g;
setTimeout(() => run(), 100);
const xml = new DOMParser().parseFromString(src, "application/xml");
const data = client.fetch("id");
const msg = "Never use javascript: URLs";
context.log.info("clean");
"#;
        let masked_clean = mask_js_source(safe_patterns);
        let mut clean_errors = Vec::new();
        scan_js_forbidden_sinks("ui/clean_ext.js", &masked_clean, &mut clean_errors);
        assert_eq!(clean_errors, Vec::new());
    }

    #[test]
    fn css_linter_handles_media_id_pseudo_selectors_z_index_comments_calc_and_color4() {
        let valid_media = r"
@media (min-width: 600px) {
    #abc:hover,
    #def:focus-visible {
        color: var(--text);
        background: color-mix(in srgb, var(--accent) 20%, transparent);
        z-index: /* allowed */ 1200;
    }
}
";
        assert_eq!(
            lint_css_source("ui/media-valid.css", valid_media),
            Vec::new()
        );

        let invalid_css = r"
@media (min-width: 600px) {
    #abc:hover {
        z-index: /* hidden */ 1201;
        color: oklch(0.7 0.15 180);
        background: oklab(0.6 0.1 -0.1);
        border-color: hwb(120 10% 20%);
        outline-color: lab(50% 40 59.5);
        fill: lch(52.2% 72.2 50);
        stroke: color(display-p3 1 0.5 0);
    }
    .calc-layer {
        z-index: calc(1000 + 500);
    }
}
";
        let issues = lint_css_source("ui/media-invalid.css", invalid_css);
        let z_count = issues
            .iter()
            .filter(|diag| diag.code == "css_z_index_exceeded")
            .count();
        let color_count = issues
            .iter()
            .filter(|diag| diag.code == "css_hardcoded_color_function")
            .count();
        assert_eq!(
            z_count, 2,
            "expected comment-prefixed z-index > 1200 and calc(...) to both fail: {issues:?}"
        );
        assert_eq!(
            color_count, 6,
            "expected all 6 CSS Color 4 functions to fail: {issues:?}"
        );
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
