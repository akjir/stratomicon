// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Pure, deterministic, regex-free vault-relative path exclusion matching and validation.
//!
//! Shared across vault-level exclusion rules (`core.excluded_paths`) and local version history
//! opt-out rules (`history.excluded_paths`). Supports exact paths (`"AGENTS.md"`), trailing-slash
//! directory prefixes (`"Agents/"`, `"Notizen/"`), and deterministic `O(P * T)` globs (`*` within
//! one segment, `**` across segments, `?` for one non-`/` byte).

use std::borrow::Cow;
use std::collections::BTreeSet;

use crate::path::is_forbidden_control_or_bidi;
use crate::sha256::Sha256;

/// Maximum UTF-8 byte length permitted for one path exclusion pattern.
pub const MAX_PATH_EXCLUSION_PATTERN_BYTES: usize = 512;

/// Maximum number of path exclusion patterns permitted in one configuration list.
pub const MAX_PATH_EXCLUSION_PATTERNS: usize = 64;

/// Domain tag separating vault path exclusion fingerprints from other SHA-256 digests.
const PATH_EXCLUSIONS_HASH_DOMAIN: &[u8] = b"stratomicon.vault-exclusions.v1";

/// Compiled, immutable set of vault-relative path exclusion rules with deterministic SHA-256
/// fingerprinting and OS-native or explicit case sensitivity.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PathExclusionSet {
    case_insensitive: bool,
    fingerprint: String,
    patterns: Vec<String>,
    rules: Vec<CompiledExclusionRule>,
}

impl PathExclusionSet {
    /// Creates an empty [`PathExclusionSet`] that matches no paths.
    #[must_use]
    pub fn empty() -> Self {
        Self::new_with_case_sensitivity(&[], default_path_case_insensitive())
    }

    /// Compiles `patterns` into an immutable [`PathExclusionSet`] using OS-native case sensitivity
    /// (case-sensitive on Linux, case-insensitive on Windows and Android).
    #[must_use]
    pub fn new(patterns: &[String]) -> Self {
        Self::new_with_case_sensitivity(patterns, default_path_case_insensitive())
    }

    /// Compiles `patterns` into an immutable [`PathExclusionSet`] with explicit case sensitivity.
    #[must_use]
    pub fn new_with_case_sensitivity(patterns: &[String], case_insensitive: bool) -> Self {
        let mut canonical_patterns = Vec::with_capacity(patterns.len());
        let mut rules = Vec::with_capacity(patterns.len());
        let mut fingerprint_keys = BTreeSet::new();

        for raw_pattern in patterns {
            if let Some((canonical, rule)) = compile_exclusion_rule(raw_pattern) {
                if fingerprint_keys.insert(canonical.clone()) {
                    canonical_patterns.push(canonical);
                    rules.push(rule);
                }
            }
        }

        let mut hasher = Sha256::new();
        hasher.update(PATH_EXCLUSIONS_HASH_DOMAIN);
        hasher.update(&[0, u8::from(case_insensitive)]);
        let pattern_count = u64::try_from(fingerprint_keys.len()).unwrap_or(u64::MAX);
        hasher.update(&pattern_count.to_be_bytes());
        for key in &fingerprint_keys {
            let key_len = u64::try_from(key.len()).unwrap_or(u64::MAX);
            hasher.update(&key_len.to_be_bytes());
            hasher.update(key.as_bytes());
        }
        let fingerprint = hasher.finalize_hex();

        Self {
            case_insensitive,
            fingerprint,
            patterns: canonical_patterns,
            rules,
        }
    }

    /// Returns the deterministic 64-character lowercase SHA-256 fingerprint of this rule set.
    #[must_use]
    pub fn fingerprint(&self) -> &str {
        &self.fingerprint
    }

    /// Returns true when this rule set uses case-insensitive path matching.
    #[must_use]
    pub const fn is_case_insensitive(&self) -> bool {
        self.case_insensitive
    }

    /// Returns true when `relative_path` (interpreted as a directory) or any ancestor directory
    /// matches an exclusion rule.
    #[must_use]
    pub fn is_dir_excluded(&self, relative_path: &str) -> bool {
        self.is_path_excluded(relative_path, true)
    }

    /// Returns true when no exclusion patterns are active.
    #[must_use]
    pub fn is_empty(&self) -> bool {
        self.rules.is_empty()
    }

    /// Returns true when `relative_path` (interpreted as a regular file) or any ancestor directory
    /// matches an exclusion rule.
    #[must_use]
    pub fn is_file_excluded(&self, relative_path: &str) -> bool {
        self.is_path_excluded(relative_path, false)
    }

    /// Returns true when `relative_path` (file when `is_dir == false`, directory when `is_dir == true`)
    /// or any of its ancestor directories matches an active exclusion rule.
    #[must_use]
    pub fn is_path_excluded(&self, relative_path: &str, is_dir: bool) -> bool {
        if self.rules.is_empty() {
            return false;
        }
        let normalized = normalize_relative_path_cow(relative_path);
        if normalized.is_empty() {
            return false;
        }
        if self.matches_single_target(&normalized, is_dir) {
            return true;
        }
        for (byte_index, byte) in normalized.as_bytes().iter().enumerate() {
            if *byte == b'/' {
                if let Some(ancestor) = normalized.get(..byte_index) {
                    if !ancestor.is_empty() && self.matches_single_target(ancestor, true) {
                        return true;
                    }
                }
            }
        }
        false
    }

    /// Returns the deduplicated canonical pattern strings active in this rule set.
    #[must_use]
    pub fn patterns(&self) -> &[String] {
        &self.patterns
    }

    /// Evaluates every compiled rule against a single normalized target path and directory flag.
    fn matches_single_target(&self, normalized_path: &str, is_dir: bool) -> bool {
        for rule in &self.rules {
            if rule.matches(normalized_path, is_dir, self.case_insensitive) {
                return true;
            }
        }
        false
    }
}

impl Default for PathExclusionSet {
    fn default() -> Self {
        Self::empty()
    }
}

/// Pre-compiled representation of one validated path exclusion pattern.
#[derive(Clone, Debug, Eq, PartialEq)]
enum CompiledExclusionRule {
    /// Glob pattern targeting a directory and all descendants (trailing `/` present).
    GlobDir {
        descendant_pattern: String,
        directory_pattern: String,
    },
    /// Glob pattern matching files or directories without trailing `/`.
    GlobAny(String),
    /// Exact path or directory prefix without trailing `/` (`"AGENTS.md"`, `"Notizen"`).
    LiteralAny(String),
    /// Directory prefix declared with trailing `/` (`"Agents/"`, `"Notizen/"`).
    LiteralDir(String),
}

impl CompiledExclusionRule {
    /// Returns true when `normalized_path` satisfies this compiled rule.
    fn matches(&self, normalized_path: &str, is_dir: bool, case_insensitive: bool) -> bool {
        match self {
            Self::LiteralAny(literal) => {
                eq_path_str(normalized_path, literal, case_insensitive)
                    || starts_with_dir_prefix(normalized_path, literal, case_insensitive)
            }
            Self::LiteralDir(prefix) => {
                (is_dir && eq_path_str(normalized_path, prefix, case_insensitive))
                    || starts_with_dir_prefix(normalized_path, prefix, case_insensitive)
            }
            Self::GlobDir {
                descendant_pattern,
                directory_pattern,
            } => {
                (is_dir && glob_match_str(directory_pattern, normalized_path, case_insensitive))
                    || glob_match_str(descendant_pattern, normalized_path, case_insensitive)
            }
            Self::GlobAny(pattern) => glob_match_str(pattern, normalized_path, case_insensitive),
        }
    }
}

/// Returns the default OS-native case-insensitivity flag (`true` on Windows and Android, `false` on Linux).
#[must_use]
pub const fn default_path_case_insensitive() -> bool {
    cfg!(any(windows, target_os = "android"))
}

/// Evaluates whether a vault-relative file path matches any pattern in `excluded_paths` using
/// case-sensitive matching (used by local version history retention rules).
#[must_use]
pub fn is_path_excluded_by_patterns(
    relative_path: &str,
    excluded_paths: &[String],
    is_dir: bool,
    case_insensitive: bool,
) -> bool {
    if excluded_paths.is_empty() {
        return false;
    }
    let normalized = normalize_relative_path_cow(relative_path);
    if normalized.is_empty() {
        return false;
    }
    for raw_pattern in excluded_paths {
        let Some((_, rule)) = compile_exclusion_rule(raw_pattern) else {
            continue;
        };
        if rule.matches(&normalized, is_dir, case_insensitive) {
            return true;
        }
        for (byte_index, byte) in normalized.as_bytes().iter().enumerate() {
            if *byte == b'/' {
                if let Some(ancestor) = normalized.get(..byte_index) {
                    if !ancestor.is_empty() && rule.matches(ancestor, true, case_insensitive) {
                        return true;
                    }
                }
            }
        }
    }
    false
}

/// Validates one vault-relative exclusion pattern for `config.nom`.
///
/// Rejects empty/whitespace-only patterns, slash-only patterns, patterns exceeding
/// [`MAX_PATH_EXCLUSION_PATTERN_BYTES`], control or `BiDi` characters, and `.` / `..` segments.
#[must_use]
pub fn is_valid_path_exclusion_pattern(pattern: &str) -> bool {
    if pattern.len() > MAX_PATH_EXCLUSION_PATTERN_BYTES
        || pattern.chars().any(is_forbidden_control_or_bidi)
    {
        return false;
    }
    let trimmed = pattern.trim();
    if trimmed.is_empty() {
        return false;
    }
    let normalized = trimmed.replace('\\', "/");
    if normalized
        .split('/')
        .any(|segment| segment == ".." || segment == ".")
    {
        return false;
    }
    !normalized.trim_matches('/').is_empty()
}

/// Compiles one raw pattern into `(canonical_pattern, CompiledExclusionRule)`.
fn compile_exclusion_rule(raw_pattern: &str) -> Option<(String, CompiledExclusionRule)> {
    let trimmed = raw_pattern.trim();
    if trimmed.is_empty() {
        return None;
    }
    let has_trailing_slash = trimmed.ends_with('/') || trimmed.ends_with('\\');
    let body = normalize_relative_path_owned(trimmed);
    if body.is_empty() {
        return None;
    }
    let has_glob = body.contains('*') || body.contains('?');
    let canonical = if has_trailing_slash {
        let mut with_slash = String::with_capacity(body.len() + 1);
        with_slash.push_str(&body);
        with_slash.push('/');
        with_slash
    } else {
        body.clone()
    };
    let rule = match (has_glob, has_trailing_slash) {
        (true, true) => {
            let mut descendant_pattern = String::with_capacity(body.len() + 3);
            descendant_pattern.push_str(&body);
            descendant_pattern.push_str("/**");
            CompiledExclusionRule::GlobDir {
                descendant_pattern,
                directory_pattern: body,
            }
        }
        (true, false) => CompiledExclusionRule::GlobAny(body),
        (false, true) => CompiledExclusionRule::LiteralDir(body),
        (false, false) => CompiledExclusionRule::LiteralAny(body),
    };
    Some((canonical, rule))
}

/// Compares two path strings with optional case-insensitivity (zero allocations on ASCII paths).
fn eq_path_str(left: &str, right: &str, case_insensitive: bool) -> bool {
    if !case_insensitive {
        return left == right;
    }
    if left.is_ascii() && right.is_ascii() {
        return left.eq_ignore_ascii_case(right);
    }
    left.to_lowercase() == right.to_lowercase()
}

/// Evaluates deterministic `O(P * T)` glob matching over UTF-8 path strings with optional case folding.
fn glob_match_str(pattern: &str, text: &str, case_insensitive: bool) -> bool {
    if !case_insensitive || (pattern.is_ascii() && text.is_ascii()) {
        return glob_match_bytes(pattern.as_bytes(), text.as_bytes(), case_insensitive);
    }
    let lowered_pattern = pattern.to_lowercase();
    let lowered_text = text.to_lowercase();
    glob_match_bytes(lowered_pattern.as_bytes(), lowered_text.as_bytes(), false)
}

/// Deterministic `O(P * T)` dynamic-programming glob matcher (`*` non-slash, `**` any, `?` non-slash).
fn glob_match_bytes(pattern: &[u8], text: &[u8], ascii_case_insensitive: bool) -> bool {
    let pattern_len = pattern.len();
    let text_len = text.len();
    let mut prev_row = vec![false; text_len + 1];
    let mut curr_row = vec![false; text_len + 1];
    prev_row[0] = true;

    let mut pattern_index = 0;
    while pattern_index < pattern_len {
        curr_row.fill(false);
        let is_double_star =
            pattern[pattern_index] == b'*' && pattern.get(pattern_index + 1) == Some(&b'*');
        if is_double_star {
            let mut any_prev = false;
            for text_index in 0..=text_len {
                if prev_row[text_index] {
                    any_prev = true;
                }
                curr_row[text_index] = any_prev;
            }
            pattern_index += 2;
            if pattern.get(pattern_index) == Some(&b'/') {
                std::mem::swap(&mut prev_row, &mut curr_row);
                curr_row.fill(false);
                for text_index in 0..=text_len {
                    if prev_row[text_index]
                        && (text_index == 0 || text.get(text_index.wrapping_sub(1)) == Some(&b'/'))
                    {
                        curr_row[text_index] = true;
                    }
                    if text_index > 0 && text[text_index - 1] == b'/' && prev_row[text_index - 1] {
                        curr_row[text_index] = true;
                    }
                }
                pattern_index += 1;
            }
        } else if pattern[pattern_index] == b'*' {
            for text_index in 0..=text_len {
                if prev_row[text_index]
                    || (text_index > 0 && text[text_index - 1] != b'/' && curr_row[text_index - 1])
                {
                    curr_row[text_index] = true;
                }
            }
            pattern_index += 1;
        } else if pattern[pattern_index] == b'?' {
            for text_index in 1..=text_len {
                if text[text_index - 1] != b'/' && prev_row[text_index - 1] {
                    curr_row[text_index] = true;
                }
            }
            pattern_index += 1;
        } else {
            let expected = pattern[pattern_index];
            for text_index in 1..=text_len {
                let candidate = text[text_index - 1];
                let matches_byte = if ascii_case_insensitive {
                    candidate.eq_ignore_ascii_case(&expected)
                } else {
                    candidate == expected
                };
                if matches_byte && prev_row[text_index - 1] {
                    curr_row[text_index] = true;
                }
            }
            pattern_index += 1;
        }
        std::mem::swap(&mut prev_row, &mut curr_row);
    }

    prev_row[text_len]
}

/// Borrows `raw` without allocating when already normalized, otherwise returns a normalized copy.
fn normalize_relative_path_cow(raw: &str) -> Cow<'_, str> {
    let trimmed = raw.trim();
    if !trimmed.contains('\\') && !trimmed.starts_with('/') && !trimmed.ends_with('/') {
        return Cow::Borrowed(trimmed);
    }
    Cow::Owned(normalize_relative_path_owned(trimmed))
}

/// Normalizes backslashes to `/` and strips leading/trailing `/` characters.
fn normalize_relative_path_owned(raw: &str) -> String {
    let mut normalized = raw.trim().replace('\\', "/");
    while normalized.starts_with('/') {
        normalized.remove(0);
    }
    while normalized.ends_with('/') {
        normalized.pop();
    }
    normalized
}

/// Returns true when `path` resides strictly underneath `dir_prefix` (`"<dir_prefix>/..."`).
fn starts_with_dir_prefix(path: &str, dir_prefix: &str, case_insensitive: bool) -> bool {
    if !case_insensitive {
        return path
            .strip_prefix(dir_prefix)
            .is_some_and(|remainder| remainder.starts_with('/'));
    }
    if path.is_ascii() && dir_prefix.is_ascii() {
        let prefix_len = dir_prefix.len();
        return path.len() > prefix_len
            && path.as_bytes().get(prefix_len) == Some(&b'/')
            && path
                .get(..prefix_len)
                .is_some_and(|head| head.eq_ignore_ascii_case(dir_prefix));
    }
    let lowered_path = path.to_lowercase();
    let lowered_prefix = dir_prefix.to_lowercase();
    lowered_path
        .strip_prefix(&lowered_prefix)
        .is_some_and(|remainder| remainder.starts_with('/'))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn path_exclusion_set_matches_directories_exact_files_and_globs() {
        let rules = PathExclusionSet::new_with_case_sensitivity(
            &[
                "Agents/".to_owned(),
                "AGENTS.md".to_owned(),
                "Notizen/".to_owned(),
                "private/*.nom".to_owned(),
                "**/secrets/".to_owned(),
                "notes/draft-?.txt".to_owned(),
            ],
            false,
        );

        assert!(rules.is_dir_excluded("Agents"));
        assert!(rules.is_file_excluded("Agents/system.md"));
        assert!(rules.is_dir_excluded("Agents/sub"));
        assert!(!rules.is_file_excluded("Agents"));
        assert!(!rules.is_file_excluded("Agents2/system.md"));

        assert!(rules.is_file_excluded("AGENTS.md"));
        assert!(!rules.is_file_excluded("docs/AGENTS.md"));
        assert!(!rules.is_file_excluded("AGENTS.md.bak"));

        assert!(rules.is_dir_excluded("Notizen"));
        assert!(rules.is_file_excluded("Notizen/Secret.nom"));
        assert!(rules.is_file_excluded("Notizen/deep/a.pdf"));
        assert!(!rules.is_file_excluded("notizen/Secret.nom"));

        assert!(rules.is_file_excluded("private/alpha.nom"));
        assert!(!rules.is_file_excluded("private/sub/alpha.nom"));

        assert!(rules.is_dir_excluded("secrets"));
        assert!(rules.is_dir_excluded("team/secrets"));
        assert!(rules.is_file_excluded("team/secrets/key.nom"));
        assert!(!rules.is_file_excluded("team/secrets"));

        assert!(rules.is_file_excluded("notes/draft-1.txt"));
        assert!(!rules.is_file_excluded("notes/draft-12.txt"));
        assert!(!rules.is_file_excluded("public/readme.nom"));
    }

    #[test]
    fn ancestor_directory_glob_without_trailing_slash_excludes_descendants() {
        let rules = PathExclusionSet::new_with_case_sensitivity(&["**/Notizen".to_owned()], false);
        assert!(rules.is_dir_excluded("Notizen"));
        assert!(rules.is_dir_excluded("archive/Notizen"));
        assert!(rules.is_file_excluded("Notizen/Secret.nom"));
        assert!(rules.is_file_excluded("archive/Notizen/nested/Secret.nom"));
        assert!(!rules.is_file_excluded("archive/Notizen2/Secret.nom"));
    }

    #[test]
    fn case_insensitive_mode_matches_ascii_and_unicode_variants() {
        let rules = PathExclusionSet::new_with_case_sensitivity(
            &[
                "Notizen/".to_owned(),
                "AGENTS.md".to_owned(),
                "Übersicht/".to_owned(),
                "private/*.NOM".to_owned(),
            ],
            true,
        );

        assert!(rules.is_dir_excluded("notizen"));
        assert!(rules.is_file_excluded("NOTIZEN/secret.nom"));
        assert!(rules.is_file_excluded("agents.md"));
        assert!(rules.is_dir_excluded("übersicht"));
        assert!(rules.is_file_excluded("ÜBERSICHT/plan.nom"));
        assert!(rules.is_file_excluded("PRIVATE/alpha.nom"));
    }

    #[test]
    fn fingerprint_is_deterministic_order_independent_and_sensitive_to_changes() {
        let empty_a = PathExclusionSet::empty();
        let empty_b = PathExclusionSet::new(&[]);
        assert_eq!(empty_a.fingerprint(), empty_b.fingerprint());
        assert_eq!(empty_a.fingerprint().len(), 64);

        let set_a = PathExclusionSet::new_with_case_sensitivity(
            &["Notizen/".to_owned(), "AGENTS.md".to_owned()],
            false,
        );
        let set_b = PathExclusionSet::new_with_case_sensitivity(
            &[
                "AGENTS.md".to_owned(),
                "Notizen/".to_owned(),
                "Notizen/".to_owned(),
            ],
            false,
        );
        let set_c = PathExclusionSet::new_with_case_sensitivity(
            &["Notizen".to_owned(), "AGENTS.md".to_owned()],
            false,
        );

        assert_eq!(set_a.fingerprint(), set_b.fingerprint());
        assert_ne!(set_a.fingerprint(), empty_a.fingerprint());
        assert_ne!(
            set_a.fingerprint(),
            set_c.fingerprint(),
            "trailing slash directory rule must hash distinctly from literal path"
        );
    }

    #[test]
    fn pattern_validator_rejects_traversal_control_bidi_slash_only_and_oversized() {
        for valid in [
            "Agents/",
            "AGENTS.md",
            "Notizen/",
            "**/secrets/",
            "private/*.nom",
            "notes/draft-?.txt",
            "Übersicht/2026/",
            &"a".repeat(MAX_PATH_EXCLUSION_PATTERN_BYTES),
        ] {
            assert!(
                is_valid_path_exclusion_pattern(valid),
                "expected valid pattern `{valid}`"
            );
        }

        for invalid in [
            "",
            "   ",
            "/",
            "///",
            "\\",
            ".",
            "..",
            "../secret",
            "a/../b",
            "a/./b",
            "private/\n",
            "\rprivate/",
            "private/\0",
            "private/\u{202E}bidi",
            "private/\x7f",
            &"a".repeat(MAX_PATH_EXCLUSION_PATTERN_BYTES + 1),
        ] {
            assert!(
                !is_valid_path_exclusion_pattern(invalid),
                "expected invalid pattern `{invalid:?}`"
            );
        }
    }
}
