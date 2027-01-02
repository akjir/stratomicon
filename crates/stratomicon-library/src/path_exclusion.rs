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

/// Stack-allocated DP row capacity in `glob_match_bytes` (zero heap allocations up to 256 bytes).
const GLOB_STACK_ROW_LEN: usize = 257;

/// Domain tag separating vault path exclusion fingerprints from other SHA-256 digests.
const PATH_EXCLUSIONS_HASH_DOMAIN: &[u8] = b"stratomicon.vault-exclusions.v1";

/// Compiled, immutable set of vault-relative path exclusion rules with deterministic SHA-256
/// fingerprinting and OS-native or explicit case sensitivity.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PathExclusionSet {
    case_insensitive: bool,
    fingerprint: String,
    has_glob_any: bool,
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
            if let Some((canonical, rule)) = compile_exclusion_rule(raw_pattern, case_insensitive) {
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

        let has_glob_any = rules
            .iter()
            .any(|rule| matches!(rule, CompiledExclusionRule::GlobAny(_)));

        Self {
            case_insensitive,
            fingerprint,
            has_glob_any,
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
        let folded = fold_path_case_cow(&normalized, self.case_insensitive);
        if self.matches_single_target(&folded, is_dir) {
            return true;
        }
        if !self.has_glob_any {
            return false;
        }
        for (byte_index, byte) in folded.as_bytes().iter().enumerate() {
            if *byte == b'/' {
                if let Some(ancestor) = folded.get(..byte_index) {
                    if !ancestor.is_empty() && self.matches_glob_any_target(ancestor) {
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

    /// Evaluates only [`CompiledExclusionRule::GlobAny`] rules against a folded ancestor directory.
    fn matches_glob_any_target(&self, folded_ancestor: &str) -> bool {
        for rule in &self.rules {
            if let CompiledExclusionRule::GlobAny(pattern) = rule {
                if glob_match_bytes(pattern.as_bytes(), folded_ancestor.as_bytes()) {
                    return true;
                }
            }
        }
        false
    }

    /// Evaluates every compiled rule against a single normalized, case-folded target path.
    fn matches_single_target(&self, folded_path: &str, is_dir: bool) -> bool {
        for rule in &self.rules {
            if rule.matches(folded_path, is_dir) {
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
    /// Returns true when already-folded `folded_path` satisfies this compiled rule.
    fn matches(&self, folded_path: &str, is_dir: bool) -> bool {
        match self {
            Self::LiteralAny(literal) => {
                folded_path == literal || starts_with_dir_prefix(folded_path, literal)
            }
            Self::LiteralDir(prefix) => {
                (is_dir && folded_path == prefix) || starts_with_dir_prefix(folded_path, prefix)
            }
            Self::GlobDir {
                descendant_pattern,
                directory_pattern,
            } => {
                (is_dir && glob_match_bytes(directory_pattern.as_bytes(), folded_path.as_bytes()))
                    || glob_match_bytes(descendant_pattern.as_bytes(), folded_path.as_bytes())
            }
            Self::GlobAny(pattern) => glob_match_bytes(pattern.as_bytes(), folded_path.as_bytes()),
        }
    }
}

/// Returns the default OS-native case-insensitivity flag (`true` on Windows and Android, `false` on Linux).
#[must_use]
pub const fn default_path_case_insensitive() -> bool {
    cfg!(any(windows, target_os = "android"))
}

/// Evaluates whether a vault-relative file path matches any pattern in `excluded_paths` using
/// the requested case sensitivity (used by local version history retention rules).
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
    let folded = fold_path_case_cow(&normalized, case_insensitive);
    for raw_pattern in excluded_paths {
        let Some((_, rule)) = compile_exclusion_rule(raw_pattern, case_insensitive) else {
            continue;
        };
        if rule.matches(&folded, is_dir) {
            return true;
        }
        if !matches!(rule, CompiledExclusionRule::GlobAny(_)) {
            continue;
        }
        for (byte_index, byte) in folded.as_bytes().iter().enumerate() {
            if *byte == b'/' {
                if let Some(ancestor) = folded.get(..byte_index) {
                    if !ancestor.is_empty() && rule.matches(ancestor, true) {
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

/// Compiles one raw pattern into `(canonical_pattern, CompiledExclusionRule)`, pre-lowercasing
/// the compiled matcher body when `case_insensitive` is enabled while preserving `canonical_pattern`.
fn compile_exclusion_rule(
    raw_pattern: &str,
    case_insensitive: bool,
) -> Option<(String, CompiledExclusionRule)> {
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
    let match_body = if case_insensitive {
        body.to_lowercase()
    } else {
        body
    };
    let rule = match (has_glob, has_trailing_slash) {
        (true, true) => {
            let mut descendant_pattern = String::with_capacity(match_body.len() + 3);
            descendant_pattern.push_str(&match_body);
            descendant_pattern.push_str("/**");
            CompiledExclusionRule::GlobDir {
                descendant_pattern,
                directory_pattern: match_body,
            }
        }
        (true, false) => CompiledExclusionRule::GlobAny(match_body),
        (false, true) => CompiledExclusionRule::LiteralDir(match_body),
        (false, false) => CompiledExclusionRule::LiteralAny(match_body),
    };
    Some((canonical, rule))
}

/// Folds `normalized` to lowercase once when `case_insensitive` is true (zero allocations when
/// `case_insensitive` is false or `normalized` is already lowercase ASCII).
fn fold_path_case_cow(normalized: &str, case_insensitive: bool) -> Cow<'_, str> {
    if !case_insensitive {
        return Cow::Borrowed(normalized);
    }
    if normalized.is_ascii() {
        if normalized.as_bytes().iter().any(u8::is_ascii_uppercase) {
            return Cow::Owned(normalized.to_ascii_lowercase());
        }
        return Cow::Borrowed(normalized);
    }
    Cow::Owned(normalized.to_lowercase())
}

/// Deterministic `O(P * T)` dynamic-programming glob matcher (`*` non-slash, `**` any, `?` non-slash)
/// using stack-backed `[bool; 257]` scratch rows and spilling to `Vec` only when `text.len() > 256`.
fn glob_match_bytes(pattern: &[u8], text: &[u8]) -> bool {
    let row_len = text.len() + 1;
    if row_len <= GLOB_STACK_ROW_LEN {
        let mut prev_stack = [false; GLOB_STACK_ROW_LEN];
        let mut curr_stack = [false; GLOB_STACK_ROW_LEN];
        return glob_match_bytes_with_rows(
            pattern,
            text,
            &mut prev_stack[..row_len],
            &mut curr_stack[..row_len],
        );
    }
    let mut prev_heap = vec![false; row_len];
    let mut curr_heap = vec![false; row_len];
    glob_match_bytes_with_rows(pattern, text, &mut prev_heap, &mut curr_heap)
}

/// Core `O(P * T)` DP glob matcher over caller-provided scratch rows of length `text.len() + 1`.
fn glob_match_bytes_with_rows<'a>(
    pattern: &[u8],
    text: &[u8],
    mut prev_row: &'a mut [bool],
    mut curr_row: &'a mut [bool],
) -> bool {
    let pattern_len = pattern.len();
    let text_len = text.len();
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
                if text[text_index - 1] == expected && prev_row[text_index - 1] {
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

/// Normalizes backslashes to `/` and strips leading/trailing `/` characters in `O(L)` time.
fn normalize_relative_path_owned(raw: &str) -> String {
    let trimmed = raw.trim();
    if !trimmed.contains('\\') {
        return trimmed.trim_matches('/').to_owned();
    }
    trimmed.replace('\\', "/").trim_matches('/').to_owned()
}

/// Returns true when already-folded `path` resides strictly underneath `dir_prefix` (`"<dir_prefix>/..."`).
fn starts_with_dir_prefix(path: &str, dir_prefix: &str) -> bool {
    path.strip_prefix(dir_prefix)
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

    #[test]
    fn long_leading_slashes_deep_multi_glob_paths_and_non_ascii_case_folding_match_accurately() {
        // 1. Long leading/trailing slashes normalize in O(L) without quadratic shifting.
        let slash_prefix = "/".repeat(10_000);
        let backslash_prefix = "\\".repeat(10_000);
        let slash_rules = PathExclusionSet::new_with_case_sensitivity(
            &[
                format!("{slash_prefix}Agents/"),
                format!("{backslash_prefix}Notizen\\"),
            ],
            false,
        );
        assert_eq!(slash_rules.patterns(), &["Agents/", "Notizen/"]);
        assert!(slash_rules.is_file_excluded(&format!("{slash_prefix}Agents/system.nom")));
        assert!(slash_rules.is_file_excluded(&format!("{backslash_prefix}Notizen\\plan.nom")));
        assert!(!slash_rules.is_file_excluded(&format!("{slash_prefix}Public/ok.nom")));

        // 2. Deep multi-glob paths exercising both stack-backed (<= 256 B) and heap-spilled (> 256 B) DP rows.
        let deep_rules = PathExclusionSet::new_with_case_sensitivity(
            &[
                "**/archive/**/secret-??/*.nom".to_owned(),
                format!("**/deep/{}/*.nom", "segment/".repeat(36).trim_matches('/')),
            ],
            false,
        );
        let short_deep_path = "a/b/archive/c/d/secret-01/note.nom";
        assert!(short_deep_path.len() < GLOB_STACK_ROW_LEN);
        assert!(deep_rules.is_file_excluded(short_deep_path));
        assert!(!deep_rules.is_file_excluded("a/b/archive/c/d/secret-001/note.nom"));

        let long_prefix = "level/".repeat(48);
        let long_deep_path = format!("{long_prefix}archive/sub/dir/secret-99/report.nom");
        assert!(long_deep_path.len() > GLOB_STACK_ROW_LEN);
        assert!(deep_rules.is_file_excluded(&long_deep_path));
        assert!(!deep_rules.is_file_excluded(&format!(
            "{long_prefix}archive/sub/dir/public-99/report.nom"
        )));

        let long_pattern_match = format!(
            "root/deep/{}/leaf.nom",
            "segment/".repeat(36).trim_matches('/')
        );
        assert!(long_pattern_match.len() > GLOB_STACK_ROW_LEN);
        assert!(deep_rules.is_file_excluded(&long_pattern_match));

        // 3. Non-ASCII case-insensitive matching across PathExclusionSet and is_path_excluded_by_patterns.
        let unicode_patterns = vec![
            "Übersicht/**/Änderung-?.NOM".to_owned(),
            "Öffentlich/".to_owned(),
        ];
        let insensitive_rules =
            PathExclusionSet::new_with_case_sensitivity(&unicode_patterns, true);
        let sensitive_rules = PathExclusionSet::new_with_case_sensitivity(&unicode_patterns, false);
        assert_eq!(insensitive_rules.patterns(), unicode_patterns.as_slice());

        assert!(insensitive_rules.is_file_excluded("übersicht/2026/sub/änderung-1.nom"));
        assert!(insensitive_rules.is_file_excluded("ÜBERSICHT/ÄNDERUNG-a.nom"));
        assert!(insensitive_rules.is_dir_excluded("öffentlich"));
        assert!(insensitive_rules.is_file_excluded("ÖFFENTLICH/doc.nom"));
        assert!(!sensitive_rules.is_file_excluded("übersicht/2026/sub/änderung-1.nom"));
        assert!(!sensitive_rules.is_file_excluded("öffentlich/doc.nom"));

        assert!(is_path_excluded_by_patterns(
            "übersicht/2026/änderung-2.nom",
            &unicode_patterns,
            false,
            true,
        ));
        assert!(!is_path_excluded_by_patterns(
            "übersicht/2026/änderung-2.nom",
            &unicode_patterns,
            false,
            false,
        ));
    }

    #[test]
    fn deep_nested_paths_match_with_and_without_glob_any_rules() {
        let non_glob_any_rules = PathExclusionSet::new_with_case_sensitivity(
            &[
                "Agents/".to_owned(),
                "AGENTS.md".to_owned(),
                "**/secrets/".to_owned(),
                "workspace/**/cache/".to_owned(),
            ],
            false,
        );
        assert!(
            !non_glob_any_rules.has_glob_any,
            "literal and trailing-slash glob rules must not enable ancestor GlobAny scans"
        );

        let deep_clean = "l0/l1/l2/l3/l4/l5/l6/l7/l8/l9/l10/l11/l12/l13/l14/note.nom";
        assert!(!non_glob_any_rules.is_file_excluded(deep_clean));
        assert!(non_glob_any_rules
            .is_file_excluded("Agents/l1/l2/l3/l4/l5/l6/l7/l8/l9/l10/l11/l12/l13/l14/note.nom"));
        assert!(non_glob_any_rules
            .is_file_excluded("l0/l1/l2/l3/l4/l5/secrets/l6/l7/l8/l9/l10/l11/l12/l13/note.nom"));
        assert!(
            non_glob_any_rules.is_file_excluded("workspace/a/b/c/d/e/cache/f/g/h/i/j/k/l/note.nom")
        );
        assert!(!non_glob_any_rules
            .is_file_excluded("l0/l1/l2/l3/l4/l5/secrets_public/l6/l7/l8/note.nom"));

        let mixed_rules = PathExclusionSet::new_with_case_sensitivity(
            &[
                "Agents/".to_owned(),
                "**/secrets/".to_owned(),
                "**/private-??".to_owned(),
            ],
            false,
        );
        assert!(
            mixed_rules.has_glob_any,
            "GlobAny pattern must enable ancestor GlobAny checks"
        );
        assert!(
            mixed_rules.is_file_excluded("l0/l1/l2/l3/private-07/l4/l5/l6/l7/l8/l9/l10/secret.nom")
        );
        assert!(mixed_rules.is_dir_excluded("l0/l1/l2/l3/private-07/l4/l5/l6/l7/l8"));
        assert!(!mixed_rules.is_file_excluded("l0/l1/l2/l3/private-007/l4/l5/l6/l7/l8/public.nom"));
        assert!(mixed_rules.is_file_excluded("l0/l1/l2/l3/secrets/l4/l5/l6/l7/key.nom"));
    }
}
