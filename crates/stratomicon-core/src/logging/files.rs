// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Daily diagnostic log file I/O, atomic full rewrites, retention pruning, stream deletion,
//! bounded directory listing, and safe read-only historical log file inspection.

use std::collections::BTreeSet;
use std::fs::{self, File, OpenOptions};
use std::io::{BufWriter, Error as IoError, ErrorKind, Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};

use stratomicon_library::{parse_utc_date_days, sanitize_slug_token};

use crate::error::CoreError;
use crate::fs_util::write_bytes_atomically;

use super::sanitize::parse_log_line_entry;
use super::types::{
    count_parsed_entry, LogFileContent, LogFileSummary, LogLineEntry, LOG_FILE_PREFIX,
    LOG_FILE_SUFFIX, MAX_LOG_FILES_LISTED, MAX_LOG_FILE_BYTES, MAX_RETAINED_LOG_DAYS,
    MAX_RETAINED_LOG_FILES,
};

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
    let safe_platform = sanitize_slug_token(platform, "unknown", 24);
    let safe_vault = sanitize_slug_token(vault_id, "app", 48);
    let expected_tail = format!("_{safe_platform}_{safe_vault}{LOG_FILE_SUFFIX}");
    let mut matched = Vec::new();

    for entry_result in fs::read_dir(directory)? {
        let entry = entry_result?;
        let file_type = entry.file_type()?;
        if file_type.is_symlink() || !file_type.is_file() {
            continue;
        }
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
        if let Some(days) = parse_utc_date_days(date_part) {
            matched.push((days, entry.path()));
        }
    }
    Ok(matched)
}

/// Deletes all canonical local daily log files matching `platform` inside `directory`
/// across every vault stream (including `app`) when global diagnostic logging is disabled.
pub(super) fn delete_all_platform_log_files(
    directory: &Path,
    platform: &str,
) -> Result<usize, CoreError> {
    if !directory.is_dir() {
        return Ok(0);
    }
    let safe_platform = sanitize_slug_token(platform, "unknown", 24);
    let mut deleted: usize = 0;

    for entry_result in fs::read_dir(directory)? {
        let entry = entry_result?;
        let file_type = entry.file_type()?;
        if file_type.is_symlink() || !file_type.is_file() {
            continue;
        }
        let file_name = entry.file_name();
        let Some(name_str) = file_name.to_str() else {
            continue;
        };
        let Some(parsed) = parse_log_file_name(name_str) else {
            continue;
        };
        if parsed.platform == safe_platform && fs::remove_file(entry.path()).is_ok() {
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
    if !directory.is_dir() {
        return Ok(0);
    }
    let stream_files = collect_stream_log_files(directory, platform, vault_id)?;
    let mut deleted: usize = 0;
    for (_, path) in stream_files {
        if fs::remove_file(&path).is_ok() {
            deleted += 1;
        }
    }
    Ok(deleted)
}

/// Lists retained regular non-symlink diagnostic log files inside `directory` sorted newest first.
pub(super) fn list_log_files(
    directory: &Path,
    active_file_name: Option<&str>,
) -> Result<Vec<LogFileSummary>, CoreError> {
    if !directory.is_dir() {
        return Ok(Vec::new());
    }
    let mut entries: Vec<(i64, LogFileSummary)> = Vec::new();
    for entry_result in fs::read_dir(directory)? {
        let entry = entry_result?;
        let file_type = entry.file_type()?;
        if file_type.is_symlink() || !file_type.is_file() {
            continue;
        }
        let file_name_os = entry.file_name();
        let Some(file_name) = file_name_os.to_str() else {
            continue;
        };
        let Some(parsed) = parse_log_file_name(file_name) else {
            continue;
        };
        let size_bytes = entry.metadata().map_or(0, |meta| meta.len());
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

/// Opens a buffered append handle to `path` after verifying parent directories and non-symlink regular file type.
pub(super) fn open_append_log_file(path: &Path) -> Result<BufWriter<File>, CoreError> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
    }
    if let Ok(existing_metadata) = fs::symlink_metadata(path) {
        let file_type = existing_metadata.file_type();
        if file_type.is_symlink() || !file_type.is_file() {
            return Err(CoreError::Io(IoError::new(
                ErrorKind::InvalidInput,
                "Diagnostic log file must be a regular non-symlink file.",
            )));
        }
    }
    let file = OpenOptions::new().create(true).append(true).open(path)?;
    if !file.metadata()?.is_file() {
        return Err(CoreError::Io(IoError::new(
            ErrorKind::InvalidInput,
            "Diagnostic log file must be a regular file.",
        )));
    }
    Ok(BufWriter::new(file))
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
    if !is_safe_log_slug(platform, 24) || !is_safe_log_slug(vault_slug, 48) {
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
    if !directory.is_dir() {
        return Ok(0);
    }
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
    let path = directory.join(file_name);
    let (text, size_bytes, truncated) =
        read_trailing_file_utf8_with_meta(&path, MAX_LOG_FILE_BYTES)?;
    let mut lines = Vec::new();
    let mut total_entries = 0usize;
    let mut warning_count = 0usize;
    let mut error_count = 0usize;
    let mut crash_count = 0usize;
    let mut plugin_set = BTreeSet::new();
    let mut seq = 0u64;

    for raw_line in text.lines() {
        if raw_line.is_empty() {
            continue;
        }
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
        truncated,
        warning_count,
    })
}

/// Reads at most the trailing `max_bytes` of `path` as lossy UTF-8 text after symlink and file-type checks.
pub(super) fn read_trailing_file_utf8(path: &Path, max_bytes: usize) -> Result<String, CoreError> {
    let (text, _, _) = read_trailing_file_utf8_with_meta(path, max_bytes)?;
    Ok(text)
}

/// Atomically writes all buffered diagnostic lines to `path` via [`write_bytes_atomically`].
pub(super) fn write_full_log_file(
    path: &Path,
    entries: &[&LogLineEntry],
    expected_bytes: usize,
) -> Result<(), CoreError> {
    if path.parent().is_none() {
        return Ok(());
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
        true,
        CoreError::InvalidVaultPathSegment,
    )
}

/// Returns true when `token` is a non-empty bounded lowercase slug matching `sanitize_slug_token`.
fn is_safe_log_slug(token: &str, max_len: usize) -> bool {
    !token.is_empty()
        && token.len() <= max_len
        && token
            .bytes()
            .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'-')
}

/// Reads at most the trailing `max_bytes` of `path`, returning `(utf8_text, file_size, truncated)`.
fn read_trailing_file_utf8_with_meta(
    path: &Path,
    max_bytes: usize,
) -> Result<(String, u64, bool), CoreError> {
    let pre_open_metadata = fs::symlink_metadata(path)?;
    let pre_open_type = pre_open_metadata.file_type();
    if pre_open_type.is_symlink() || !pre_open_type.is_file() {
        return Err(CoreError::Io(IoError::new(
            ErrorKind::InvalidInput,
            "Diagnostic log file must be a regular non-symlink file.",
        )));
    }

    let mut file = File::open(path)?;
    let post_open_metadata = file.metadata()?;
    if !post_open_metadata.is_file() {
        return Err(CoreError::Io(IoError::new(
            ErrorKind::InvalidInput,
            "Diagnostic log file must be a regular file.",
        )));
    }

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
}
