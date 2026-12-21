// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Daily diagnostic log file I/O, atomic full rewrites, retention pruning, stream deletion,
//! and bounded trailing reads.

use std::fs::{self, File, OpenOptions};
use std::io::{BufWriter, Error as IoError, ErrorKind, Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};

use stratomicon_library::{parse_utc_date_days, sanitize_slug_token};

use crate::error::CoreError;
use crate::fs_util::write_bytes_atomically;

use super::types::{
    LOG_FILE_PREFIX, LOG_FILE_SUFFIX, MAX_RETAINED_LOG_DAYS, MAX_RETAINED_LOG_FILES,
};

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

/// Reads at most the trailing `max_bytes` of `path` as lossy UTF-8 text after symlink and file-type checks.
pub(super) fn read_trailing_file_utf8(path: &Path, max_bytes: usize) -> Result<String, CoreError> {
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
            return Ok(remainder.to_owned());
        }
    }
    Ok(text.into_owned())
}

/// Atomically writes all buffered diagnostic lines to `path` via [`write_bytes_atomically`].
pub(super) fn write_full_log_file(
    path: &Path,
    lines: &[String],
    expected_bytes: usize,
) -> Result<(), CoreError> {
    if path.parent().is_none() {
        return Ok(());
    }
    let mut payload = String::with_capacity(expected_bytes);
    for line in lines {
        payload.push_str(line);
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

#[cfg(test)]
mod tests {
    use std::time::{SystemTime, UNIX_EPOCH};

    use stratomicon_library::parse_utc_date_days;

    use super::*;

    fn unique_dir(label: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_or(0, |duration| duration.as_nanos());
        std::env::temp_dir().join(format!(
            "stratomicon-log-files-{label}-{}-{nanos}",
            std::process::id()
        ))
    }

    #[test]
    fn prune_expired_log_files_retains_five_files_including_preexisting_today_file() {
        let dir = unique_dir("today-off-by-one");
        fs::create_dir_all(&dir).expect("create dir");
        let today = parse_utc_date_days("2026-11-28").expect("today");

        // Seed today plus 5 earlier days within the 7-day window (6 total).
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
}
