// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Internal filesystem helpers for atomic sibling temporary-file writes inside `stratomicon-core`.

use std::fs;
use std::path::Path;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

use crate::error::CoreError;

/// Monotonic sequence counter preventing temporary filename collisions across rapid writes.
static TEMP_FILE_SEQUENCE: AtomicU64 = AtomicU64::new(0);

/// Writes UTF-8 `content` atomically to `target_path` via a sibling temporary file and rename.
///
/// When `create_parent_dirs` is true, missing parent directories are created before staging.
///
/// # Errors
///
/// Returns `missing_parent_error` when `target_path` has no parent directory, or [`CoreError::Io`]
/// when writing or atomically renaming the temporary file fails.
pub(crate) fn write_utf8_atomically(
    target_path: &Path,
    temp_prefix: &str,
    temp_suffix: &str,
    content: &str,
    create_parent_dirs: bool,
    missing_parent_error: CoreError,
) -> Result<(), CoreError> {
    let Some(parent_directory) = target_path.parent() else {
        return Err(missing_parent_error);
    };
    if create_parent_dirs && !parent_directory.as_os_str().is_empty() {
        fs::create_dir_all(parent_directory)?;
    }

    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0_u128, |duration| duration.as_nanos());
    let sequence = TEMP_FILE_SEQUENCE.fetch_add(1, Ordering::Relaxed);
    let temp_name = format!(
        ".{temp_prefix}.{}.{nanos}.{sequence}{temp_suffix}",
        std::process::id()
    );
    let temp_path = if parent_directory.as_os_str().is_empty() {
        target_path.with_file_name(temp_name)
    } else {
        parent_directory.join(temp_name)
    };

    fs::write(&temp_path, content.as_bytes())?;
    if let Err(rename_error) = fs::rename(&temp_path, target_path) {
        let _ = fs::remove_file(&temp_path);
        return Err(CoreError::Io(rename_error));
    }
    Ok(())
}
