// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Daily diagnostic log file I/O, atomic full rewrites, retention pruning, stream deletion,
//! bounded directory listing, and safe read-only historical log file inspection.

use std::collections::{BTreeSet, VecDeque};
use std::ffi::OsStr;
use std::fs::{self, File, Metadata, ReadDir};
use std::io::{Error as IoError, ErrorKind, Read, Seek, SeekFrom};
#[cfg(unix)]
use std::os::unix::fs::MetadataExt;
use std::path::{Path, PathBuf};

use stratomicon_library::{parse_utc_date_days, sanitize_slug_token};

use crate::error::CoreError;
use crate::fs_util::{
    ensure_dir_not_symlinked, ensure_non_symlink_directory, is_symlink_or_reparse_point,
    open_regular_file_append_nofollow, open_regular_file_nofollow, write_bytes_atomically,
};
use crate::runtime::INTERNAL_METADATA_DIRECTORY;

use super::parse::parse_log_line_entry;
use super::types::{
    count_parsed_entry, is_header_line, LogFileContent, LogFileSummary, LogLineEntry,
    LOG_FILE_PREFIX, LOG_FILE_SUFFIX, MAX_LOG_FILES_LISTED, MAX_LOG_FILE_BYTES, MAX_LOG_LINES,
    MAX_RETAINED_LOG_DAYS, MAX_RETAINED_LOG_FILES,
};

/// Standardized error message returned when a target diagnostic log file path is symlinked or non-regular.
const LOG_FILE_REGULAR_ERROR: &str = "Diagnostic log file path must be a regular non-symlink file.";

/// Standardized error message returned when the diagnostic log directory or `.stratomicon` parent is symlinked.
const LOG_STORAGE_DIR_ERROR: &str =
    "Diagnostic log storage directory must be a non-symlink directory.";

/// Maximum leading `@meta` header lines preserved separately when reading a historical log file.
const MAX_LOG_HEADER_LINES: usize = 8;

/// Platform regular-file identity snapshot detecting external deletion, truncation, or replacement.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(super) struct ActiveLogFileIdentity {
    #[cfg(unix)]
    device: u64,
    #[cfg(unix)]
    inode: u64,
}

impl ActiveLogFileIdentity {
    /// Extracts platform regular-file identity metadata from an already-verified file handle.
    #[must_use]
    pub(super) fn from_metadata(metadata: &Metadata) -> Self {
        #[cfg(unix)]
        {
            Self {
                device: metadata.dev(),
                inode: metadata.ino(),
            }
        }
        #[cfg(not(unix))]
        {
            let _ = metadata;
            Self {}
        }
    }
}

/// Verified append handle and post-open regular-file state returned by [`open_append_log_file`].
pub(super) struct OpenedAppendLogFile {
    pub(super) file: File,
    pub(super) identity: ActiveLogFileIdentity,
    pub(super) is_empty: bool,
}

/// Parsed metadata extracted from a validated canonical daily diagnostic log filename.
pub(super) struct ParsedLogFileName {
    pub(super) date_utc: String,
    pub(super) epoch_days: i64,
    pub(super) platform: String,
    pub(super) vault_slug: String,
}

/// Lists dated log files belonging strictly to `(platform, vault_id)` as `(epoch_days, path)`.
pub(super) fn collect_stream_log_files(
    directory: &Path,
    platform: &str,
    vault_id: &str,
) -> Result<Vec<(i64, PathBuf)>, CoreError> {
    let Some(entries) = open_log_directory_entries(directory)? else {
        return Ok(Vec::new());
    };
    let safe_platform = sanitize_slug_token(platform, "unknown", 24);
    let safe_vault = sanitize_slug_token(vault_id, "app", 48);
    let expected_tail = format!("_{safe_platform}_{safe_vault}{LOG_FILE_SUFFIX}");
    let mut matched = Vec::new();

    for entry_result in entries {
        let entry = entry_result?;
        let file_name = entry.file_name();
        let Some(name_str) = file_name.to_str() else {
            continue;
        };
        let Some(without_prefix) = name_str.strip_prefix(LOG_FILE_PREFIX) else {
            continue;
        };
        let Some(date_part) = without_prefix.strip_suffix(&expected_tail) else {
            continue;
        };
        let Some(days) = parse_utc_date_days(date_part) else {
            continue;
        };
        let path = entry.path();
        if read_regular_log_entry_metadata(&path)?.is_none() {
            continue;
        }
        matched.push((days, path));
    }
    Ok(matched)
}

/// Deletes all canonical local daily log files matching `platform` inside `directory`
/// across every vault stream (including `app`) when global diagnostic logging is disabled.
pub(super) fn delete_all_platform_log_files(
    directory: &Path,
    platform: &str,
) -> Result<usize, CoreError> {
    let Some(entries) = open_log_directory_entries(directory)? else {
        return Ok(0);
    };
    let safe_platform = sanitize_slug_token(platform, "unknown", 24);
    let mut deleted: usize = 0;

    for entry_result in entries {
        let entry = entry_result?;
        let file_name = entry.file_name();
        let Some(name_str) = file_name.to_str() else {
            continue;
        };
        let Some(parsed) = parse_log_file_name(name_str) else {
            continue;
        };
        if parsed.platform != safe_platform {
            continue;
        }
        let path = entry.path();
        if read_regular_log_entry_metadata(&path)?.is_none() {
            continue;
        }
        if fs::remove_file(&path).is_ok() {
            deleted += 1;
        }
    }
    Ok(deleted)
}

/// Deletes all dated daily log files matching `(platform, vault_id)` inside `directory`.
pub(super) fn delete_stream_log_files(
    directory: &Path,
    platform: &str,
    vault_id: &str,
) -> Result<usize, CoreError> {
    let stream_files = collect_stream_log_files(directory, platform, vault_id)?;
    let mut deleted: usize = 0;
    for (_, path) in stream_files {
        if fs::remove_file(&path).is_ok() {
            deleted += 1;
        }
    }
    Ok(deleted)
}

/// Ensures `directory` (and any enclosing `.stratomicon` parent) exists as a real non-symlink,
/// non-reparse-point directory without traversing existing symbolic links or junctions.
pub(super) fn ensure_non_symlink_log_directory(directory: &Path) -> Result<(), CoreError> {
    let target = normalize_log_directory_path(directory);
    if let Some(parent) = target
        .parent()
        .filter(|parent| !parent.as_os_str().is_empty())
    {
        if parent.file_name().and_then(OsStr::to_str) == Some(INTERNAL_METADATA_DIRECTORY) {
            if let Some(vault_root) = parent.parent().filter(|root| !root.as_os_str().is_empty()) {
                fs::create_dir_all(vault_root)?;
            }
            ensure_non_symlink_directory(parent, LOG_STORAGE_DIR_ERROR)?;
        } else {
            fs::create_dir_all(parent)?;
        }
    }
    ensure_non_symlink_directory(&target, LOG_STORAGE_DIR_ERROR)
}

/// Verifies that `path` still refers to the same non-empty regular non-symlink file represented by
/// `expected_identity`, returning `Ok(true)` when unchanged, `Ok(false)` when deleted, truncated
/// empty, or replaced by another regular file, and `Err` when replaced by a symlink or non-file.
pub(super) fn is_active_log_path_unchanged(
    path: &Path,
    expected_identity: ActiveLogFileIdentity,
) -> Result<bool, CoreError> {
    match fs::symlink_metadata(path) {
        Ok(metadata) => {
            if is_symlink_or_reparse_point(&metadata) || !metadata.file_type().is_file() {
                return Err(CoreError::Io(IoError::new(
                    ErrorKind::InvalidInput,
                    LOG_FILE_REGULAR_ERROR,
                )));
            }
            if metadata.len() == 0 {
                return Ok(false);
            }
            #[cfg(unix)]
            {
                Ok(ActiveLogFileIdentity::from_metadata(&metadata) == expected_identity)
            }
            #[cfg(not(unix))]
            {
                let _ = expected_identity;
                Ok(true)
            }
        }
        Err(error) if error.kind() == ErrorKind::NotFound => Ok(false),
        Err(error) => Err(CoreError::Io(error)),
    }
}

/// Lists retained regular non-symlink diagnostic log files inside `directory` sorted newest first.
pub(super) fn list_log_files(
    directory: &Path,
    active_file_name: Option<&str>,
) -> Result<Vec<LogFileSummary>, CoreError> {
    let Some(read_dir) = open_log_directory_entries(directory)? else {
        return Ok(Vec::new());
    };
    let mut entries: Vec<(i64, LogFileSummary)> = Vec::new();
    for entry_result in read_dir {
        let entry = entry_result?;
        let file_name_os = entry.file_name();
        let Some(file_name) = file_name_os.to_str() else {
            continue;
        };
        let Some(parsed) = parse_log_file_name(file_name) else {
            continue;
        };
        let Some(metadata) = read_regular_log_entry_metadata(&entry.path())? else {
            continue;
        };
        let size_bytes = metadata.len();
        let is_active = active_file_name.is_some_and(|active| active == file_name);
        entries.push((
            parsed.epoch_days,
            LogFileSummary {
                date_utc: parsed.date_utc,
                file_name: file_name.to_owned(),
                is_active,
                platform: parsed.platform,
                size_bytes,
                vault_slug: parsed.vault_slug,
            },
        ));
    }

    entries.sort_unstable_by(|left, right| {
        right
            .1
            .is_active
            .cmp(&left.1.is_active)
            .then_with(|| right.0.cmp(&left.0))
            .then_with(|| left.1.file_name.cmp(&right.1.file_name))
    });
    entries.truncate(MAX_LOG_FILES_LISTED);
    Ok(entries.into_iter().map(|(_, summary)| summary).collect())
}

/// Opens a verified append handle to `path` after checking parent directories and non-symlink regular file type.
pub(super) fn open_append_log_file(path: &Path) -> Result<OpenedAppendLogFile, CoreError> {
    if let Some(parent) = path
        .parent()
        .filter(|parent| !parent.as_os_str().is_empty())
    {
        ensure_non_symlink_log_directory(parent)?;
    }
    let file = open_regular_file_append_nofollow(path)?;
    let metadata = file.metadata()?;
    let identity = ActiveLogFileIdentity::from_metadata(&metadata);
    let is_empty = metadata.len() == 0;
    Ok(OpenedAppendLogFile {
        file,
        identity,
        is_empty,
    })
}

/// Validates and parses a canonical `stratomicon_<YYYY-MM-DD>_<platform>_<vault>.log` filename.
#[must_use]
pub(super) fn parse_log_file_name(file_name: &str) -> Option<ParsedLogFileName> {
    if file_name.contains('/') || file_name.contains('\\') || file_name.contains('\0') {
        return None;
    }
    let body = file_name
        .strip_prefix(LOG_FILE_PREFIX)?
        .strip_suffix(LOG_FILE_SUFFIX)?;
    let (date_utc, rest) = body.split_once('_')?;
    let epoch_days = parse_utc_date_days(date_utc)?;
    let (platform, vault_slug) = rest.split_once('_')?;
    if !is_safe_log_slug(platform, 24, false) || !is_safe_log_slug(vault_slug, 48, true) {
        return None;
    }
    Some(ParsedLogFileName {
        date_utc: date_utc.to_owned(),
        epoch_days,
        platform: platform.to_owned(),
        vault_slug: vault_slug.to_owned(),
    })
}

/// Deletes expired (`> MAX_RETAINED_LOG_DAYS`) and excess (`> MAX_RETAINED_LOG_FILES`) files
/// for the `(platform, vault_id)` stream, preserving today's slot without off-by-one eviction.
pub(super) fn prune_expired_log_files(
    directory: &Path,
    platform: &str,
    vault_id: &str,
    today_days: i64,
) -> Result<usize, CoreError> {
    let mut files = collect_stream_log_files(directory, platform, vault_id)?;
    files.sort_unstable_by(|left, right| right.0.cmp(&left.0).then_with(|| left.1.cmp(&right.1)));

    let cutoff_days = today_days.saturating_sub(MAX_RETAINED_LOG_DAYS);
    let max_other_files = MAX_RETAINED_LOG_FILES.saturating_sub(1);
    let mut deleted: usize = 0;
    let mut retained_other_count: usize = 0;

    for (file_days, path) in files {
        let is_today = file_days == today_days;
        let is_expired = file_days < cutoff_days;
        if is_expired || (!is_today && retained_other_count >= max_other_files) {
            if fs::remove_file(&path).is_ok() {
                deleted += 1;
            }
        } else if !is_today {
            retained_other_count += 1;
        }
    }
    Ok(deleted)
}

/// Safely reads and parses one retained diagnostic log file strictly within `directory`.
pub(super) fn read_log_file_by_name(
    directory: &Path,
    file_name: &str,
) -> Result<LogFileContent, CoreError> {
    if parse_log_file_name(file_name).is_none() {
        return Err(CoreError::InvalidLogFileName);
    }
    ensure_log_directory_not_symlinked(directory)?;
    let path = directory.join(file_name);
    let (text, size_bytes, bytes_truncated) =
        read_trailing_file_utf8_with_meta(&path, MAX_LOG_FILE_BYTES)?;

    let mut header_raw_lines: Vec<&str> = Vec::new();
    let mut body_raw_lines: VecDeque<&str> = VecDeque::new();
    let mut in_leading_header = true;
    let mut lines_truncated = false;

    for raw_line in text.lines() {
        if raw_line.is_empty() {
            continue;
        }
        if in_leading_header
            && is_header_line(raw_line)
            && header_raw_lines.len() < MAX_LOG_HEADER_LINES
        {
            header_raw_lines.push(raw_line);
            continue;
        }
        in_leading_header = false;
        let max_body_lines = MAX_LOG_LINES.saturating_sub(header_raw_lines.len());
        if body_raw_lines.len() >= max_body_lines {
            let _ = body_raw_lines.pop_front();
            lines_truncated = true;
        }
        body_raw_lines.push_back(raw_line);
    }

    let retained_count = header_raw_lines.len().saturating_add(body_raw_lines.len());
    let mut lines = Vec::with_capacity(retained_count);
    let mut total_entries = 0usize;
    let mut warning_count = 0usize;
    let mut error_count = 0usize;
    let mut crash_count = 0usize;
    let mut plugin_set = BTreeSet::new();
    let mut seq = 0u64;

    for raw_line in header_raw_lines.into_iter().chain(body_raw_lines) {
        seq = seq.saturating_add(1);
        let entry = parse_log_line_entry(raw_line, seq);
        count_parsed_entry(
            &entry,
            &mut total_entries,
            &mut warning_count,
            &mut error_count,
            &mut crash_count,
            &mut plugin_set,
        );
        lines.push(entry);
    }

    Ok(LogFileContent {
        crash_count,
        error_count,
        file_name: file_name.to_owned(),
        lines,
        plugin_sources: plugin_set.into_iter().collect(),
        size_bytes,
        total_entries,
        truncated: bytes_truncated || lines_truncated,
        warning_count,
    })
}

/// Reads at most the trailing `max_bytes` of `path` as lossy UTF-8 text after symlink and file-type checks.
pub(super) fn read_trailing_file_utf8(path: &Path, max_bytes: usize) -> Result<String, CoreError> {
    if let Some(parent) = path
        .parent()
        .filter(|parent| !parent.as_os_str().is_empty())
    {
        ensure_log_directory_not_symlinked(parent)?;
    }
    let (text, _, _) = read_trailing_file_utf8_with_meta(path, max_bytes)?;
    Ok(text)
}

/// Atomically writes all buffered diagnostic lines to `path` via [`write_bytes_atomically`].
pub(super) fn write_full_log_file(
    path: &Path,
    entries: &[&LogLineEntry],
    expected_bytes: usize,
) -> Result<(), CoreError> {
    let Some(parent) = path
        .parent()
        .filter(|parent| !parent.as_os_str().is_empty())
    else {
        return Ok(());
    };
    ensure_non_symlink_log_directory(parent)?;
    match fs::symlink_metadata(path) {
        Ok(metadata) => {
            if is_symlink_or_reparse_point(&metadata) || !metadata.file_type().is_file() {
                return Err(CoreError::Io(IoError::new(
                    ErrorKind::InvalidInput,
                    LOG_FILE_REGULAR_ERROR,
                )));
            }
        }
        Err(error) if error.kind() == ErrorKind::NotFound => {}
        Err(error) => return Err(CoreError::Io(error)),
    }
    let mut payload = String::with_capacity(expected_bytes);
    for entry in entries {
        payload.push_str(&entry.text);
        payload.push('\n');
    }
    write_bytes_atomically(
        path,
        "stratomicon-log",
        ".tmp",
        payload.as_bytes(),
        false,
        CoreError::InvalidVaultPathSegment,
    )
}

/// Verifies that `directory` (and any enclosing `.stratomicon` parent) is not a symlink,
/// reparse point, or non-directory when present on disk.
fn ensure_log_directory_not_symlinked(directory: &Path) -> Result<(), CoreError> {
    let target = normalize_log_directory_path(directory);
    if let Some(parent) = target
        .parent()
        .filter(|parent| !parent.as_os_str().is_empty())
    {
        if parent.file_name().and_then(OsStr::to_str) == Some(INTERNAL_METADATA_DIRECTORY) {
            ensure_dir_not_symlinked(parent, LOG_STORAGE_DIR_ERROR)?;
        }
    }
    ensure_dir_not_symlinked(&target, LOG_STORAGE_DIR_ERROR)
}

/// Returns true when `token` is a non-empty bounded lowercase slug matching `sanitize_slug_token`.
fn is_safe_log_slug(token: &str, max_len: usize, allow_underscore: bool) -> bool {
    !token.is_empty()
        && token.len() <= max_len
        && token.bytes().all(|byte| {
            byte.is_ascii_lowercase()
                || byte.is_ascii_digit()
                || byte == b'-'
                || (allow_underscore && byte == b'_')
        })
}

/// Normalizes trailing separators and `.` components before inspecting parent and target links.
fn normalize_log_directory_path(directory: &Path) -> PathBuf {
    let normalized: PathBuf = directory.components().collect();
    if normalized.as_os_str().is_empty() {
        return directory.to_path_buf();
    }
    normalized
}

/// Opens `directory` for listing only after confirming neither it nor an enclosing `.stratomicon`
/// directory is symlinked, returning `Ok(None)` when absent.
fn open_log_directory_entries(directory: &Path) -> Result<Option<ReadDir>, CoreError> {
    ensure_log_directory_not_symlinked(directory)?;
    match fs::read_dir(directory) {
        Ok(entries) => Ok(Some(entries)),
        Err(error) if error.kind() == ErrorKind::NotFound => Ok(None),
        Err(error) => Err(CoreError::Io(error)),
    }
}

/// Inspects `path` with `symlink_metadata`, returning `Ok(Some(metadata))` only for real regular
/// non-symlink, non-reparse-point files.
fn read_regular_log_entry_metadata(path: &Path) -> Result<Option<Metadata>, CoreError> {
    match fs::symlink_metadata(path) {
        Ok(metadata) => {
            if is_symlink_or_reparse_point(&metadata) || !metadata.file_type().is_file() {
                Ok(None)
            } else {
                Ok(Some(metadata))
            }
        }
        Err(error) if error.kind() == ErrorKind::NotFound => Ok(None),
        Err(error) => Err(CoreError::Io(error)),
    }
}

/// Reads at most the trailing `max_bytes` of `path`, returning `(utf8_text, file_size, truncated)`.
fn read_trailing_file_utf8_with_meta(
    path: &Path,
    max_bytes: usize,
) -> Result<(String, u64, bool), CoreError> {
    let (mut file, post_open_metadata) = open_regular_file_nofollow(path)?;

    let file_length = post_open_metadata.len();
    let max_bytes_u64 = u64::try_from(max_bytes).unwrap_or(u64::MAX);
    let mut skipped_partial_line = false;

    if file_length > max_bytes_u64 {
        file.seek(SeekFrom::Start(file_length - max_bytes_u64))?;
        skipped_partial_line = true;
    }

    let capacity = usize::try_from(file_length.min(max_bytes_u64)).unwrap_or(max_bytes);
    let mut bytes = Vec::with_capacity(capacity);
    file.take(max_bytes_u64).read_to_end(&mut bytes)?;

    let text = String::from_utf8_lossy(&bytes);
    if skipped_partial_line {
        if let Some((_, remainder)) = text.split_once('\n') {
            return Ok((remainder.to_owned(), file_length, true));
        }
    }
    Ok((text.into_owned(), file_length, skipped_partial_line))
}

#[cfg(test)]
mod tests {
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::time::{SystemTime, UNIX_EPOCH};

    use stratomicon_library::parse_utc_date_days;

    use super::*;

    static TEST_DIR_SEQUENCE: AtomicU64 = AtomicU64::new(0);

    fn unique_dir(label: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_or(0, |duration| duration.as_nanos());
        let sequence = TEST_DIR_SEQUENCE.fetch_add(1, Ordering::Relaxed);
        std::env::temp_dir().join(format!(
            "stratomicon-log-files-{label}-{}-{nanos}-{sequence}",
            std::process::id()
        ))
    }

    #[test]
    fn prune_expired_log_files_retains_five_files_including_preexisting_today_file() {
        let dir = unique_dir("today-off-by-one");
        fs::create_dir_all(&dir).expect("create dir");
        let today = parse_utc_date_days("2026-11-28").expect("today");

        for date in [
            "2026-11-23",
            "2026-11-24",
            "2026-11-25",
            "2026-11-26",
            "2026-11-27",
            "2026-11-28",
        ] {
            let name = format!("stratomicon_{date}_linux_demo.log");
            fs::write(dir.join(name), "entry\n").expect("seed log");
        }

        let deleted =
            prune_expired_log_files(&dir, "linux", "demo", today).expect("prune must succeed");
        assert_eq!(deleted, 1, "only the 6th oldest file should be pruned");

        let remaining =
            collect_stream_log_files(&dir, "linux", "demo").expect("list remaining files");
        assert_eq!(
            remaining.len(),
            MAX_RETAINED_LOG_FILES,
            "existing today file + 4 recent days must keep all 5 retained files"
        );
        assert!(dir.join("stratomicon_2026-11-28_linux_demo.log").exists());
        assert!(dir.join("stratomicon_2026-11-24_linux_demo.log").exists());
        assert!(!dir.join("stratomicon_2026-11-23_linux_demo.log").exists());

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn list_and_read_log_files_enforce_filename_validation_and_parse_structured_entries() {
        let dir = unique_dir("list-read");
        fs::create_dir_all(&dir).expect("create dir");
        let file_a = "stratomicon_2026-11-27_linux_vault-a.log";
        let file_b = "stratomicon_2026-11-28_linux_vault-a.log";
        fs::write(
            dir.join(file_a),
            "2026-11-27T10:00:00.000Z [WARN ] [PLUGIN:pdf] pdf.slow | message=\"slow\" pages=4\n",
        )
        .expect("write file a");
        fs::write(
            dir.join(file_b),
            "2026-11-28T10:00:00.000Z [CRASH] [CORE     ] app.panic | message=\"boom\"\n",
        )
        .expect("write file b");
        fs::write(dir.join("unrelated.txt"), "ignore\n").expect("write unrelated");

        let listed = list_log_files(&dir, Some(file_b)).expect("list log files");
        assert_eq!(listed.len(), 2);
        assert_eq!(listed[0].file_name, file_b);
        assert!(listed[0].is_active);
        assert_eq!(listed[1].file_name, file_a);
        assert!(!listed[1].is_active);

        let content_a = read_log_file_by_name(&dir, file_a).expect("read file a");
        assert_eq!(content_a.warning_count, 1);
        assert_eq!(content_a.plugin_sources, vec!["pdf".to_owned()]);
        assert_eq!(content_a.lines[0].event.as_deref(), Some("pdf.slow"));
        assert_eq!(
            content_a.lines[0].fields.get("pages").map(String::as_str),
            Some("4")
        );

        let content_b = read_log_file_by_name(&dir, file_b).expect("read file b");
        assert_eq!(content_b.crash_count, 1);
        assert_eq!(content_b.error_count, 1);

        assert!(matches!(
            read_log_file_by_name(&dir, "../etc/passwd"),
            Err(CoreError::InvalidLogFileName)
        ));
        assert!(matches!(
            read_log_file_by_name(&dir, "unrelated.txt"),
            Err(CoreError::InvalidLogFileName)
        ));

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn parse_log_file_name_accepts_underscore_vault_slugs_and_rejects_unsafe_tokens() {
        let parsed = parse_log_file_name("stratomicon_2026-12-26_linux_my_vault-4welc0.log")
            .expect("vault slug with underscores must be accepted");
        assert_eq!(parsed.date_utc, "2026-12-26");
        assert_eq!(parsed.platform, "linux");
        assert_eq!(parsed.vault_slug, "my_vault-4welc0");

        for invalid in [
            "stratomicon_2026-12-26_linux_../escape.log",
            "stratomicon_2026-12-26_linux_My_Vault.log",
            "stratomicon_2026-12-26_linux_.log",
            "stratomicon_2026-12-26_linux_vault.txt",
        ] {
            assert!(
                parse_log_file_name(invalid).is_none(),
                "unsafe log filename `{invalid}` must be rejected"
            );
        }
    }

    #[test]
    fn read_log_file_by_name_enforces_max_log_lines_ceiling() {
        let directory = unique_dir("line-amplification");
        fs::create_dir_all(&directory).expect("create directory");
        let file_name = "stratomicon_2026-12-26_linux_demo.log";
        let body = "a\n".repeat(super::super::types::MAX_LOG_LINES * 4);
        fs::write(directory.join(file_name), &body).expect("write log file");

        let content = read_log_file_by_name(&directory, file_name).expect("read log file");
        assert!(
            content.lines.len() <= super::super::types::MAX_LOG_LINES,
            "parsed lines ({}) must not exceed MAX_LOG_LINES ({})",
            content.lines.len(),
            super::super::types::MAX_LOG_LINES
        );
        assert!(
            content.truncated,
            "line-capped file read must set truncated = true"
        );

        let header_and_body_name = "stratomicon_2026-12-25_linux_demo.log";
        let mut seeded = String::from(
            "=== STRATOMICON DIAGNOSTIC LOG ===\n@meta format=1 file=test.log\n==================================\n",
        );
        for index in 0..(super::super::types::MAX_LOG_LINES + 50) {
            let _ = std::fmt::Write::write_fmt(
                &mut seeded,
                format_args!("2026-12-25T10:00:00.000Z [INFO ] [CORE     ] tick | step={index}\n"),
            );
        }
        fs::write(directory.join(header_and_body_name), &seeded)
            .expect("write header and body log file");
        let bounded = read_log_file_by_name(&directory, header_and_body_name)
            .expect("read header and body log file");
        assert_eq!(bounded.lines.len(), super::super::types::MAX_LOG_LINES);
        assert!(bounded.truncated);
        assert!(bounded.lines[0].is_header);
        assert!(bounded.lines.last().is_some_and(|entry| entry
            .text
            .contains(&format!("step={}", super::super::types::MAX_LOG_LINES + 49))));

        let meta_flood_name = "stratomicon_2026-12-24_linux_demo.log";
        let meta_flood = "@meta spam=1\n".repeat(super::super::types::MAX_LOG_LINES * 2);
        fs::write(directory.join(meta_flood_name), &meta_flood).expect("write meta flood");
        let bounded_meta =
            read_log_file_by_name(&directory, meta_flood_name).expect("read meta flood");
        assert!(bounded_meta.lines.len() <= super::super::types::MAX_LOG_LINES);
        assert!(bounded_meta.truncated);

        let _ = fs::remove_dir_all(&directory);
    }

    #[cfg(unix)]
    #[test]
    fn read_and_append_log_file_reject_concurrent_symlink_swap_toctou() {
        use std::io::Write;
        use std::sync::atomic::AtomicBool;
        use std::sync::Arc;
        use std::thread;

        let directory = unique_dir("symlink-toctou");
        fs::create_dir_all(&directory).expect("create directory");
        let victim = directory.join("victim.secret");
        fs::write(&victim, "SECRET_VICTIM_DATA\n").expect("write victim");
        let log_path = directory.join("stratomicon_2026-12-26_linux_demo.log");
        fs::write(&log_path, "legit\n").expect("write legit");

        let stop = Arc::new(AtomicBool::new(false));
        let stop_worker = Arc::clone(&stop);
        let swap_directory = directory.clone();
        let swap_victim = victim.clone();
        let swap_target = log_path.clone();

        let swapper = thread::spawn(move || {
            let temporary_link = swap_directory.join(".swap-link");
            let temporary_regular = swap_directory.join(".swap-reg");
            while !stop_worker.load(Ordering::Relaxed) {
                let _ = fs::remove_file(&temporary_link);
                let _ = std::os::unix::fs::symlink(&swap_victim, &temporary_link);
                let _ = fs::rename(&temporary_link, &swap_target);

                let _ = fs::write(&temporary_regular, "legit\n");
                let _ = fs::rename(&temporary_regular, &swap_target);
            }
        });

        let mut leaked_victim = false;
        for _ in 0..5_000 {
            if let Ok((text, _, _)) =
                read_trailing_file_utf8_with_meta(&log_path, MAX_LOG_FILE_BYTES)
            {
                if text.contains("SECRET_VICTIM_DATA") {
                    leaked_victim = true;
                    break;
                }
            }
            if let Ok(mut opened) = open_append_log_file(&log_path) {
                let _ = opened.file.write_all(b"APPENDED_LOG_LINE\n");
            }
        }

        stop.store(true, Ordering::Relaxed);
        let _ = swapper.join();

        let victim_after = fs::read_to_string(&victim).expect("read victim");
        let _ = fs::remove_dir_all(&directory);

        assert!(
            !leaked_victim,
            "TOCTOU symlink swap leaked victim file contents"
        );
        assert_eq!(
            victim_after, "SECRET_VICTIM_DATA\n",
            "TOCTOU symlink swap must never append log lines into symlink victim"
        );
    }
}
