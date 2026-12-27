// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Pure, I/O-free data models, retention bounds, validation, and glob/prefix path exclusions for
//! Stratomicon's local version history.

use std::fmt::{Display, Formatter, Result as FmtResult};

use stratomicon_library::{encode_base64, NomUtcTimestamp};

use crate::error::CoreError;
use crate::index_health::IndexHealthStatus;

/// Default maximum history entries returned by [`crate::CoreApi::list_document_history`].
pub const DEFAULT_HISTORY_LIST_LIMIT: usize = 100;

/// Default maximum snapshot age in days (`30` days).
pub const DEFAULT_HISTORY_MAX_AGE_DAYS: u32 = 30;

/// Default maximum retained history entries per document (`50` versions).
pub const DEFAULT_HISTORY_MAX_ENTRIES_PER_DOCUMENT: usize = 50;

/// Default maximum total blob storage retained for one vault (`64 MiB`).
pub const DEFAULT_HISTORY_MAX_TOTAL_BYTES: u64 = 64 * 1024 * 1024;

/// Prefix identifying canonical local history entry identifiers (`hv-...`).
pub(crate) const HISTORY_ENTRY_ID_PREFIX: &str = "hv-";

/// On-disk schema version written into `<vault_root>/.stratomicon/history/manifest.json`.
pub const HISTORY_MANIFEST_SCHEMA_VERSION: u32 = 1;

/// Maximum configurable snapshot retention age in days (`3650` days / ~10 years).
pub const MAX_HISTORY_AGE_DAYS: u32 = 3_650;

/// Maximum configurable retained versions per individual document.
pub const MAX_HISTORY_ENTRIES_PER_DOCUMENT: usize = 1_000;

/// Maximum byte length of a validated history `entry_id`.
pub const MAX_HISTORY_ENTRY_ID_BYTES: usize = 64;

/// Maximum entries returned by a single `list_document_history` query.
pub const MAX_HISTORY_LIST_LIMIT: usize = 1_000;

/// Maximum permitted `manifest.json` size in bytes (`16 MiB`).
pub const MAX_HISTORY_MANIFEST_BYTES: usize = 16 * 1024 * 1024;

/// Maximum permitted byte length of a single captured history snapshot (`16 MiB`).
pub const MAX_HISTORY_SNAPSHOT_BYTES: usize = 16 * 1024 * 1024;

/// Maximum configurable vault-wide history storage budget (`10 GiB`).
pub const MAX_HISTORY_TOTAL_BYTES: u64 = 10 * 1024 * 1024 * 1024;

/// Minimum configurable snapshot retention age in days (`1` day).
pub const MIN_HISTORY_AGE_DAYS: u32 = 1;

/// Minimum configurable retained versions per individual document (`1`).
pub const MIN_HISTORY_ENTRIES_PER_DOCUMENT: usize = 1;

/// Minimum configurable vault-wide history storage budget (`1` byte).
pub const MIN_HISTORY_TOTAL_BYTES: u64 = 1;

/// Target document selector for [`crate::CoreApi::purge_document_history`].
#[derive(Clone, Debug, Default, Eq, PartialEq)]
pub struct HistoryDocumentTarget {
    /// Optional 10-character Base62 entity identifier selecting all history entries for that entity.
    pub entity_id: Option<String>,
    /// Optional vault-relative path selecting all history entries captured at that path.
    pub relative_path: Option<String>,
}

/// Metadata describing one captured pre-write snapshot inside `<vault_root>/.stratomicon/history/`.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct HistoryEntryMeta {
    /// Exact byte length of the captured pre-write file snapshot.
    pub byte_size: u64,
    /// UTC timestamp when the pre-write snapshot was captured.
    pub captured_at: NomUtcTimestamp,
    /// Optional change group identifier (`cg-<10-base62>`) when captured inside a change group.
    pub change_group_id: Option<String>,
    /// Stable 10-character Base62 `.nom` entity identifier when the target was a `.nom` entity.
    pub entity_id: Option<String>,
    /// Unique lexicographically sortable entry identifier (`hv-<utc>-<seq>-<base62>`).
    pub entry_id: String,
    /// Canonical mutation operation name (`save_entity`, `update_block`, `delete_entity`, etc.).
    pub operation: String,
    /// Classified mutation origin (`user`, `mcp`, `plugin`, `sync`, `external_reconciliation`, `restore`).
    pub origin: HistoryOrigin,
    /// Normalized vault-relative path at the time the snapshot was captured.
    pub path: String,
    /// Canonical `sha256:<64-lowercase-hex>` content revision of the captured pre-write bytes.
    pub previous_revision: String,
    /// Canonical `sha256:<64-lowercase-hex>` revision written to disk, or `None` for deletions.
    pub resulting_revision: Option<String>,
}

/// Filter parameters for [`crate::CoreApi::list_document_history`].
#[derive(Clone, Debug, Default, Eq, PartialEq)]
pub struct HistoryListRequest {
    /// Optional change group identifier filter (`cg-<10-base62>`).
    pub change_group_id: Option<String>,
    /// Optional 10-character Base62 `.nom` entity identifier filter.
    pub entity_id: Option<String>,
    /// Optional maximum entries returned (`1..=MAX_HISTORY_LIST_LIMIT`, default `100`).
    pub limit: Option<usize>,
    /// Optional normalized vault-relative file path filter.
    pub relative_path: Option<String>,
}

/// Paginated/bounded result returned by [`crate::CoreApi::list_document_history`].
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct HistoryListResult {
    /// True when local version history capture is currently enabled by vault config.
    pub enabled: bool,
    /// Matching history entries sorted newest-first (`(captured_at, entry_id)` descending).
    pub entries: Vec<HistoryEntryMeta>,
    /// Total unique snapshot blob bytes currently retained across the active vault.
    pub total_bytes: u64,
    /// Total matching entries prior to `limit` truncation.
    pub total_count: usize,
    /// True when more matching entries exist beyond the returned `entries` slice.
    pub truncated: bool,
}

/// Classified mutation source recorded on every local history snapshot.
#[derive(Clone, Copy, Debug, Eq, Hash, PartialEq)]
pub enum HistoryOrigin {
    /// External filesystem reconciliation change.
    ExternalReconciliation,
    /// Model Context Protocol tool mutation.
    Mcp,
    /// Permission-verified plugin file mutation.
    Plugin,
    /// Explicit document version restore via `restore_document_version`.
    Restore,
    /// Synchronization engine mutation.
    Sync,
    /// Direct user, UI, HTTP REST, or internal API mutation.
    User,
}

impl HistoryOrigin {
    /// Returns the canonical lowercase `snake_case` wire discriminator.
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::ExternalReconciliation => "external_reconciliation",
            Self::Mcp => "mcp",
            Self::Plugin => "plugin",
            Self::Restore => "restore",
            Self::Sync => "sync",
            Self::User => "user",
        }
    }

    /// Parses a canonical lowercase `snake_case` wire discriminator into a [`HistoryOrigin`].
    #[must_use]
    pub fn from_wire_str(raw: &str) -> Option<Self> {
        match raw {
            "external_reconciliation" => Some(Self::ExternalReconciliation),
            "mcp" => Some(Self::Mcp),
            "plugin" => Some(Self::Plugin),
            "restore" => Some(Self::Restore),
            "sync" => Some(Self::Sync),
            "user" => Some(Self::User),
            _ => None,
        }
    }
}

impl Display for HistoryOrigin {
    fn fmt(&self, formatter: &mut Formatter<'_>) -> FmtResult {
        formatter.write_str(self.as_str())
    }
}

/// Summary returned by [`crate::CoreApi::purge_document_history`] and [`crate::CoreApi::purge_vault_history`].
#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub struct HistoryPurgeResult {
    /// Number of unreferenced content-addressed blob files deleted from disk.
    pub deleted_blobs: usize,
    /// Number of manifest metadata entries removed.
    pub deleted_entries: usize,
    /// Total bytes reclaimed from deleted blob files.
    pub reclaimed_bytes: u64,
}

/// Request payload for OCC-protected [`crate::CoreApi::restore_document_version`].
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct HistoryRestoreRequest {
    /// History snapshot entry identifier to restore.
    pub entry_id: String,
    /// Expected current `sha256:<64-lowercase-hex>` revision on disk.
    ///
    /// Required whenever the target file currently exists on disk (prevents silently overwriting
    /// concurrent edits). Must be `None` when recreating a previously deleted file.
    pub expected_revision: Option<String>,
}

/// Result returned by [`crate::CoreApi::restore_document_version`] after Stage 3-5 commit.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct HistoryRestoreResult {
    /// Entry identifier of the new `origin = restore` backup snapshot captured before overwriting,
    /// or `None` when recreating a deleted file or when history capture is disabled/excluded.
    pub backup_entry_id: Option<String>,
    /// Stable 10-character Base62 `.nom` entity identifier when the restored file is a valid `.nom` entity.
    pub entity_id: Option<String>,
    /// Resulting `SQLite` index health status after Stage 4 synchronization.
    pub index_status: IndexHealthStatus,
    /// Content revision observed on disk immediately before restore (`None` if recreated after deletion).
    pub previous_revision: Option<String>,
    /// Normalized vault-relative path written by the restore operation.
    pub relative_path: String,
    /// Original history `entry_id` whose bytes were restored.
    pub restored_from_entry_id: String,
    /// Canonical `sha256:<64-lowercase-hex>` content revision of the restored file on disk.
    pub revision: String,
}

/// Configurable per-vault retention and privacy policy governing local version history.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct HistoryRetentionPolicy {
    /// Enables automatic pre-write snapshot capture in `MutationCoordinator` (default `true`).
    pub enabled: bool,
    /// Glob or directory-prefix patterns for sensitive vault-relative paths never recorded in history.
    pub excluded_paths: Vec<String>,
    /// Maximum age in days before snapshots are pruned deterministically (default `30`).
    pub max_age_days: u32,
    /// Maximum retained snapshots per individual document (default `50`).
    pub max_entries_per_document: usize,
    /// Maximum total unique snapshot blob bytes retained per vault (default `64 MiB`).
    pub max_total_bytes: u64,
}

impl Default for HistoryRetentionPolicy {
    fn default() -> Self {
        Self {
            enabled: true,
            excluded_paths: Vec::new(),
            max_age_days: DEFAULT_HISTORY_MAX_AGE_DAYS,
            max_entries_per_document: DEFAULT_HISTORY_MAX_ENTRIES_PER_DOCUMENT,
            max_total_bytes: DEFAULT_HISTORY_MAX_TOTAL_BYTES,
        }
    }
}

impl HistoryRetentionPolicy {
    /// Returns true when `relative_path` matches any configured exclusion rule.
    #[must_use]
    pub fn is_path_excluded(&self, relative_path: &str) -> bool {
        is_history_path_excluded(relative_path, &self.excluded_paths)
    }
}

/// Loaded historical snapshot pairing verified metadata with exact raw pre-write bytes.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct HistorySnapshot {
    /// Exact raw pre-write file bytes verified against `entry.previous_revision`.
    pub bytes: Vec<u8>,
    /// Snapshot metadata from `manifest.json`.
    pub entry: HistoryEntryMeta,
}

impl HistorySnapshot {
    /// Returns the raw snapshot bytes encoded as standard Base64.
    #[must_use]
    pub fn bytes_base64(&self) -> String {
        encode_base64(&self.bytes)
    }

    /// Returns the snapshot bytes as a UTF-8 string slice when valid UTF-8.
    #[must_use]
    pub fn content_utf8(&self) -> Option<&str> {
        std::str::from_utf8(&self.bytes).ok()
    }
}

/// Returns true when normalized vault-relative `relative_path` matches any pattern in `excluded_paths`.
///
/// Supports exact relative paths (`"secrets.nom"`), directory prefixes (`"private/"` or `"private"`),
/// and deterministic non-backtracking globs (`*` within one path segment, `**` across path segments,
/// and `?` for one non-`/` byte).
#[must_use]
pub fn is_history_path_excluded(relative_path: &str, excluded_paths: &[String]) -> bool {
    let normalized_path = normalize_relative_pattern(relative_path);
    if normalized_path.is_empty() {
        return false;
    }
    for raw_pattern in excluded_paths {
        if matches_exclusion_pattern(&normalized_path, raw_pattern) {
            return true;
        }
    }
    false
}

/// Validates one exclusion pattern stored in `history.excluded_paths` config.
#[must_use]
pub(crate) fn is_valid_history_exclusion_pattern(pattern: &str) -> bool {
    if pattern.len() > 512
        || pattern
            .bytes()
            .any(|byte| byte == 0 || byte == b'\n' || byte == b'\r')
    {
        return false;
    }
    let trimmed = pattern.trim();
    if trimmed.is_empty() {
        return false;
    }
    let normalized = trimmed.replace('\\', "/");
    !normalized
        .split('/')
        .any(|segment| segment == ".." || segment == ".")
}

/// Validates a caller-provided history `entry_id` rejecting empty, oversized, or traversal tokens.
///
/// # Errors
///
/// Returns [`CoreError::HistoryInvalidInput`] when `entry_id` fails strict safe-ASCII validation.
pub(crate) fn validate_history_entry_id(entry_id: &str) -> Result<&str, CoreError> {
    let trimmed = entry_id.trim();
    if trimmed.is_empty()
        || trimmed.len() > MAX_HISTORY_ENTRY_ID_BYTES
        || !trimmed.starts_with(HISTORY_ENTRY_ID_PREFIX)
    {
        return Err(CoreError::HistoryInvalidInput);
    }
    let valid = trimmed
        .bytes()
        .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_'));
    if !valid {
        return Err(CoreError::HistoryInvalidInput);
    }
    Ok(trimmed)
}

/// Deterministic `O(P * T)` dynamic-programming glob matcher (`*` non-slash, `**` any, `?` non-slash).
fn glob_match_path(pattern: &[u8], text: &[u8]) -> bool {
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
            // `**` matches zero or more bytes including `/`.
            let mut any_prev = false;
            for text_index in 0..=text_len {
                if prev_row[text_index] {
                    any_prev = true;
                }
                curr_row[text_index] = any_prev;
            }
            pattern_index += 2;
            // Optional trailing `/` after `**` (e.g. `**/foo.nom` matching root `foo.nom`).
            if pattern.get(pattern_index) == Some(&b'/') {
                std::mem::swap(&mut prev_row, &mut curr_row);
                curr_row.fill(false);
                // Allow skipping the `/` when `**` matched empty prefix at start or right after `/`.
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
            // Single `*` matches zero or more non-`/` bytes.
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

/// Evaluates one normalized exclusion pattern against `normalized_path`.
fn matches_exclusion_pattern(normalized_path: &str, raw_pattern: &str) -> bool {
    let trimmed = raw_pattern.trim();
    if trimmed.is_empty() {
        return false;
    }
    let has_trailing_slash = trimmed.ends_with('/') || trimmed.ends_with('\\');
    let pattern = normalize_relative_pattern(trimmed);
    if pattern.is_empty() {
        return false;
    }
    let has_glob = pattern.contains('*') || pattern.contains('?');
    if has_glob {
        if has_trailing_slash {
            let directory_glob = format!("{pattern}/**");
            return glob_match_path(directory_glob.as_bytes(), normalized_path.as_bytes());
        }
        return glob_match_path(pattern.as_bytes(), normalized_path.as_bytes());
    }
    if normalized_path == pattern {
        return true;
    }
    normalized_path
        .strip_prefix(&pattern)
        .is_some_and(|remainder| remainder.starts_with('/'))
}

/// Normalizes slashes and trims leading/trailing `/` from a vault-relative path or pattern.
fn normalize_relative_pattern(raw: &str) -> String {
    let mut normalized = raw.trim().replace('\\', "/");
    while normalized.starts_with('/') {
        normalized.remove(0);
    }
    while normalized.ends_with('/') {
        normalized.pop();
    }
    normalized
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn exclusion_matcher_supports_exact_prefix_and_globs() {
        let rules = vec![
            "secrets/".to_owned(),
            "vault-key.nom".to_owned(),
            "private/*.nom".to_owned(),
            "**/credentials/**".to_owned(),
            "notes/draft-?.txt".to_owned(),
        ];

        assert!(is_history_path_excluded("secrets/a.nom", &rules));
        assert!(is_history_path_excluded("secrets/nested/b.nom", &rules));
        assert!(is_history_path_excluded("vault-key.nom", &rules));
        assert!(is_history_path_excluded("private/alpha.nom", &rules));
        assert!(!is_history_path_excluded("private/sub/alpha.nom", &rules));
        assert!(is_history_path_excluded("credentials/token.txt", &rules));
        assert!(is_history_path_excluded(
            "a/b/credentials/token.txt",
            &rules
        ));
        assert!(is_history_path_excluded("notes/draft-1.txt", &rules));
        assert!(!is_history_path_excluded("notes/draft-12.txt", &rules));
        assert!(!is_history_path_excluded("public/readme.nom", &rules));
    }

    #[test]
    fn validate_history_entry_id_accepts_canonical_and_rejects_traversal() {
        assert!(validate_history_entry_id("hv-20261223T160000Z-000001-Ab12Cd").is_ok());
        assert!(matches!(
            validate_history_entry_id(""),
            Err(CoreError::HistoryInvalidInput)
        ));
        assert!(matches!(
            validate_history_entry_id("../manifest"),
            Err(CoreError::HistoryInvalidInput)
        ));
        assert!(matches!(
            validate_history_entry_id("hv-bad/slash"),
            Err(CoreError::HistoryInvalidInput)
        ));
    }

    #[test]
    fn trailing_slash_directory_globs_exclude_files_inside_matched_directories() {
        let rules = vec![
            "**/secrets/".to_owned(),
            "*/private/".to_owned(),
            "private-*/".to_owned(),
            "notes/draft-?/".to_owned(),
            "**/win-secrets\\".to_owned(),
            "scoped/*/".to_owned(),
        ];

        assert!(is_history_path_excluded("secrets/passwords.nom", &rules));
        assert!(is_history_path_excluded(
            "team/secrets/passwords.nom",
            &rules
        ));
        assert!(is_history_path_excluded(
            "team/secrets/nested/key.nom",
            &rules
        ));
        assert!(is_history_path_excluded("work/private/token.nom", &rules));
        assert!(is_history_path_excluded("private-1/diary.nom", &rules));
        assert!(is_history_path_excluded("notes/draft-a/note.nom", &rules));
        assert!(is_history_path_excluded("a/win-secrets/k.nom", &rules));
        assert!(is_history_path_excluded("scoped/sub/item.nom", &rules));
        assert!(!is_history_path_excluded("scoped/item.nom", &rules));
        assert!(!is_history_path_excluded(
            "team/secrets-other/a.nom",
            &rules
        ));
        assert!(!is_history_path_excluded("team/secrets", &rules));
        assert!(!is_history_path_excluded("public/readme.nom", &rules));
    }

    #[test]
    fn exclusion_pattern_validator_rejects_leading_trailing_newlines_and_oversized_padding() {
        assert!(!is_valid_history_exclusion_pattern("private/\n"));
        assert!(!is_valid_history_exclusion_pattern("\nprivate/"));
        assert!(!is_valid_history_exclusion_pattern("private/\r\n"));
        assert!(!is_valid_history_exclusion_pattern("\rprivate/"));
        assert!(!is_valid_history_exclusion_pattern("private/\0"));
        let padded_oversized = format!("{}private/", " ".repeat(600));
        assert!(!is_valid_history_exclusion_pattern(&padded_oversized));
        assert!(is_valid_history_exclusion_pattern(&"a".repeat(512)));
        assert!(!is_valid_history_exclusion_pattern(&"a".repeat(513)));
        assert!(is_valid_history_exclusion_pattern("**/secrets/"));
    }
}
