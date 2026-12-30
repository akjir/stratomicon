// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Bounded archive entry collection and atomic `.zip` / `.tar.gz` orchestration
//! for `context.systemFs.compressEntries` (`system_fs:write`).

use std::collections::BTreeSet;
use std::fs::{self, File, OpenOptions};
use std::io::ErrorKind;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};

use crate::error::IpcError;

use super::archive_tar;
use super::archive_zip;
use super::dto::SystemFsEntryDto;
use super::jobs::JobProgress;
use super::shared::{
    build_system_fs_entry, check_not_cancelled, generate_temp_entropy_token, map_io_error,
    open_verified_directory, path_exists_no_follow, validate_single_segment, validate_system_path,
    CollectedArchiveEntry, CollectedEntryKind, MapSystemFsIo, MAX_ARCHIVE_ENTRIES,
    MAX_ARCHIVE_INPUT_BYTES, MAX_BATCH_PATHS,
};

/// Maximum atomic temporary archive allocation attempts before returning a conflict error.
const MAX_TEMP_ARCHIVE_ATTEMPTS: usize = 64;

/// Monotonic counter keeping sibling temporary archive filenames unique across threads.
static TEMP_ARCHIVE_COUNTER: AtomicU64 = AtomicU64::new(1);

/// Mutable traversal state bounded by entry count, uncompressed bytes, and duplicate name tracking.
struct ArchiveCollectionState<'a> {
    cancel_flag: &'a AtomicBool,
    collected: Vec<CollectedArchiveEntry>,
    max_entries: usize,
    progress: &'a mut JobProgress,
    seen_archive_names: BTreeSet<String>,
    stack: Vec<(PathBuf, String)>,
    total_bytes: u64,
}

/// Supported archive output formats.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum ArchiveFormat {
    /// Gzipped POSIX USTAR `.tar.gz` archive.
    TarGz,
    /// PKWARE `.zip` archive with Deflate compression.
    Zip,
}

/// Compresses `source_paths` into `target_archive_path` (`.zip` or `.tar.gz`) atomically
/// without following symlinks and without overwriting an existing archive.
///
/// # Errors
///
/// Returns [`IpcError`] when inputs are invalid, target exists, bounds exceed limits, cancelled, or I/O fails.
pub(super) fn compress_entries(
    source_paths: &[String],
    target_archive_path: &str,
    raw_format: Option<&str>,
    cancel_flag: &AtomicBool,
    progress: &mut JobProgress,
) -> Result<SystemFsEntryDto, IpcError> {
    if source_paths.is_empty() || source_paths.len() > MAX_BATCH_PATHS {
        return Err(IpcError::SystemFsInvalidPath);
    }
    let target_path = validate_system_path(target_archive_path)?;
    let target_file_name = target_path
        .file_name()
        .and_then(|name| name.to_str())
        .ok_or(IpcError::SystemFsInvalidPath)?;
    let _ = validate_single_segment(target_file_name)?;
    if path_exists_no_follow(&target_path) {
        return Err(IpcError::SystemFsConflict);
    }
    let parent_directory = target_path.parent().ok_or(IpcError::SystemFsInvalidPath)?;
    let verified_parent = open_verified_directory(parent_directory)?;
    let format = resolve_archive_format(&target_path, raw_format)?;
    let (entries, total_bytes) = collect_archive_entries(source_paths, cancel_flag, progress)?;

    let total_items = u64::try_from(entries.len()).unwrap_or(u64::MAX);
    progress.begin_running(Some(total_items), Some(total_bytes));

    let (temporary_path, temporary_file) = create_temp_archive_file(parent_directory)?;
    let write_result = match format {
        ArchiveFormat::Zip => {
            archive_zip::write_zip_archive(temporary_file, &entries, cancel_flag, progress)
        }
        ArchiveFormat::TarGz => {
            archive_tar::write_tar_gz_archive(temporary_file, &entries, cancel_flag, progress)
        }
    };

    if let Err(error) = write_result {
        let _ = fs::remove_file(&temporary_path);
        return Err(error);
    }
    if let Err(error) = verified_parent.verify_path_unchanged() {
        let _ = fs::remove_file(&temporary_path);
        return Err(error);
    }
    publish_archive_no_overwrite(&temporary_path, &target_path)?;
    build_system_fs_entry(&target_path, false)
}

/// Normalizes an archive entry path for collision detection (case-folded on Windows).
fn archive_collision_key(archive_name: &str) -> String {
    let trimmed = archive_name.trim_end_matches('/');
    #[cfg(windows)]
    {
        trimmed.to_lowercase()
    }
    #[cfg(not(windows))]
    {
        trimmed.to_owned()
    }
}

/// Collects regular files, directories, and symlink records iteratively without following symlinks.
fn collect_archive_entries(
    source_paths: &[String],
    cancel_flag: &AtomicBool,
    progress: &mut JobProgress,
) -> Result<(Vec<CollectedArchiveEntry>, u64), IpcError> {
    collect_archive_entries_with_limit(source_paths, cancel_flag, progress, MAX_ARCHIVE_ENTRIES)
}

/// Collects regular files, directories, and symlink records up to `max_entries` without following symlinks.
fn collect_archive_entries_with_limit(
    source_paths: &[String],
    cancel_flag: &AtomicBool,
    progress: &mut JobProgress,
    max_entries: usize,
) -> Result<(Vec<CollectedArchiveEntry>, u64), IpcError> {
    if source_paths.len() > max_entries {
        return Err(IpcError::SystemFsOperationFailed);
    }
    progress.begin_scanning();
    let mut seen_archive_names = BTreeSet::new();
    let mut root_items: Vec<(PathBuf, String)> = Vec::with_capacity(source_paths.len());
    for raw_source in source_paths {
        check_not_cancelled(cancel_flag)?;
        let path = validate_system_path(raw_source)?;
        let base_name = path
            .file_name()
            .and_then(|name| name.to_str())
            .ok_or(IpcError::SystemFsInvalidPath)?
            .to_owned();
        if !seen_archive_names.insert(archive_collision_key(&base_name)) {
            return Err(IpcError::SystemFsConflict);
        }
        root_items.push((path, base_name));
    }

    let mut state = ArchiveCollectionState {
        cancel_flag,
        collected: Vec::new(),
        max_entries,
        progress,
        seen_archive_names,
        stack: root_items.into_iter().rev().collect(),
        total_bytes: 0,
    };

    while let Some((current_path, archive_name)) = state.stack.pop() {
        check_not_cancelled(state.cancel_flag)?;
        if state.collected.len() >= state.max_entries {
            return Err(IpcError::SystemFsOperationFailed);
        }
        process_archive_node(&current_path, archive_name, &mut state)?;
    }
    Ok((state.collected, state.total_bytes))
}

/// Atomically creates a new unpredictable hidden sibling temporary archive file via `create_new(true)`.
fn create_temp_archive_file(parent_directory: &Path) -> Result<(PathBuf, File), IpcError> {
    let process_id = std::process::id();
    for _ in 0..MAX_TEMP_ARCHIVE_ATTEMPTS {
        let sequence = TEMP_ARCHIVE_COUNTER.fetch_add(1, Ordering::Relaxed);
        let entropy = generate_temp_entropy_token(sequence);
        let candidate = parent_directory.join(format!(
            ".stratomicon-archive-{process_id}-{entropy:016x}-{sequence}.tmp"
        ));
        match OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&candidate)
        {
            Ok(file) => return Ok((candidate, file)),
            Err(io_error) if io_error.kind() == ErrorKind::AlreadyExists => {}
            Err(io_error) => return Err(map_io_error(&io_error)),
        }
    }
    Err(IpcError::SystemFsConflict)
}

/// Inspects one filesystem node without following symlinks and appends it to `state`.
fn process_archive_node(
    current_path: &Path,
    archive_name: String,
    state: &mut ArchiveCollectionState<'_>,
) -> Result<(), IpcError> {
    let metadata = fs::symlink_metadata(current_path).map_sysfs_io()?;
    let file_type = metadata.file_type();
    if file_type.is_symlink() {
        let target_text = fs::read_link(current_path)
            .map_sysfs_io()?
            .to_string_lossy()
            .into_owned();
        state.collected.push(CollectedArchiveEntry {
            archive_name,
            kind: CollectedEntryKind::Symlink { target_text },
        });
        state.progress.record_scan_discovery(
            u64::try_from(state.collected.len()).unwrap_or(u64::MAX),
            state.total_bytes,
            Some(current_path),
        );
        return Ok(());
    }
    if file_type.is_file() {
        let size_bytes = metadata.len();
        state.total_bytes = state
            .total_bytes
            .checked_add(size_bytes)
            .ok_or(IpcError::SystemFsOperationFailed)?;
        if state.total_bytes > MAX_ARCHIVE_INPUT_BYTES {
            return Err(IpcError::SystemFsOperationFailed);
        }
        state.collected.push(CollectedArchiveEntry {
            archive_name,
            kind: CollectedEntryKind::File {
                size_bytes,
                source_path: current_path.to_path_buf(),
            },
        });
        state.progress.record_scan_discovery(
            u64::try_from(state.collected.len()).unwrap_or(u64::MAX),
            state.total_bytes,
            Some(current_path),
        );
        return Ok(());
    }
    if file_type.is_dir() {
        let directory_name = format!("{archive_name}/");
        state.collected.push(CollectedArchiveEntry {
            archive_name: directory_name,
            kind: CollectedEntryKind::Directory,
        });
        state.progress.record_scan_discovery(
            u64::try_from(state.collected.len()).unwrap_or(u64::MAX),
            state.total_bytes,
            Some(current_path),
        );
        push_directory_archive_children(current_path, &archive_name, state)?;
    }
    Ok(())
}

/// Publishes `temporary_path` to `target_path` without overwriting an existing destination.
fn publish_archive_no_overwrite(temporary_path: &Path, target_path: &Path) -> Result<(), IpcError> {
    #[cfg(unix)]
    {
        publish_archive_no_overwrite_with_linker(temporary_path, target_path, |src, dst| {
            fs::hard_link(src, dst)
        })
    }
    #[cfg(not(unix))]
    {
        publish_archive_via_rename_fallback(temporary_path, target_path)
    }
}

/// Publishes a staged Unix archive atomically using `link_fn` (`fs::hard_link`) + temp unlink,
/// falling back to `fs::rename` strictly on `CrossesDevices` or `Unsupported` filesystems.
#[cfg(any(unix, test))]
fn publish_archive_no_overwrite_with_linker<L>(
    temporary_path: &Path,
    target_path: &Path,
    link_fn: L,
) -> Result<(), IpcError>
where
    L: FnOnce(&Path, &Path) -> std::io::Result<()>,
{
    match link_fn(temporary_path, target_path) {
        Ok(()) => {
            let _ = fs::remove_file(temporary_path);
            return Ok(());
        }
        Err(io_error) if io_error.kind() == ErrorKind::AlreadyExists => {
            let _ = fs::remove_file(temporary_path);
            return Err(IpcError::SystemFsConflict);
        }
        Err(io_error)
            if matches!(
                io_error.kind(),
                ErrorKind::CrossesDevices | ErrorKind::Unsupported
            ) => {}
        Err(io_error) => {
            let _ = fs::remove_file(temporary_path);
            return Err(map_io_error(&io_error));
        }
    }
    publish_archive_via_rename_fallback(temporary_path, target_path)
}

/// Publishes a staged archive via absence check + `fs::rename`, cleaning up `temporary_path` on failure.
fn publish_archive_via_rename_fallback(
    temporary_path: &Path,
    target_path: &Path,
) -> Result<(), IpcError> {
    if path_exists_no_follow(target_path) {
        let _ = fs::remove_file(temporary_path);
        return Err(IpcError::SystemFsConflict);
    }
    if let Err(io_error) = fs::rename(temporary_path, target_path) {
        let _ = fs::remove_file(temporary_path);
        return Err(map_io_error(&io_error));
    }
    Ok(())
}

/// Pushes sorted immediate children of `directory` onto the iterative archival stack while
/// enforcing cancellation, entry-cap budget, verified directory identity, and archive collisions.
fn push_directory_archive_children(
    directory: &Path,
    archive_prefix: &str,
    state: &mut ArchiveCollectionState<'_>,
) -> Result<(), IpcError> {
    check_not_cancelled(state.cancel_flag)?;
    let remaining_budget = state
        .max_entries
        .saturating_sub(state.collected.len())
        .saturating_sub(state.stack.len());
    let verified_directory = open_verified_directory(directory)?;
    let read_dir = verified_directory.read_dir()?;
    let mut children = Vec::new();
    for item_result in read_dir {
        check_not_cancelled(state.cancel_flag)?;
        verified_directory.verify_path_unchanged()?;
        if children.len() >= remaining_budget {
            return Err(IpcError::SystemFsOperationFailed);
        }
        let item = item_result.map_sysfs_io()?;
        let file_name = item.file_name();
        let child_name = file_name.to_string_lossy().into_owned();
        let child_archive_name = format!("{archive_prefix}/{child_name}");
        if !state
            .seen_archive_names
            .insert(archive_collision_key(&child_archive_name))
        {
            return Err(IpcError::SystemFsConflict);
        }
        children.push((
            verified_directory.child_logical_path(&file_name),
            child_archive_name,
        ));
    }
    children.sort_unstable_by(|left, right| right.1.cmp(&left.1));
    state.stack.extend(children);
    Ok(())
}

/// Resolves the output archive format from explicit `raw_format` or target filename extension.
fn resolve_archive_format(
    target_path: &Path,
    raw_format: Option<&str>,
) -> Result<ArchiveFormat, IpcError> {
    if let Some(format_token) = raw_format.map(str::trim).filter(|token| !token.is_empty()) {
        return match format_token.to_ascii_lowercase().as_str() {
            "zip" => Ok(ArchiveFormat::Zip),
            "tar.gz" | "tgz" => Ok(ArchiveFormat::TarGz),
            _ => Err(IpcError::SystemFsInvalidPath),
        };
    }
    let lower_name = target_path
        .file_name()
        .map_or_default(|name| name.to_string_lossy().to_ascii_lowercase());
    let has_tgz_extension = target_path
        .extension()
        .is_some_and(|extension| extension.eq_ignore_ascii_case("tgz"));
    if lower_name.ends_with(".tar.gz") || has_tgz_extension {
        Ok(ArchiveFormat::TarGz)
    } else {
        Ok(ArchiveFormat::Zip)
    }
}

#[cfg(test)]
mod tests {
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::time::{SystemTime, UNIX_EPOCH};

    use super::*;

    static ARCHIVE_TEST_SEQUENCE: AtomicU64 = AtomicU64::new(0);

    fn unique_archive_temp_dir(label: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("clock after epoch")
            .as_nanos();
        let sequence = ARCHIVE_TEST_SEQUENCE.fetch_add(1, Ordering::Relaxed);
        let path = std::env::temp_dir().join(format!(
            "stratomicon-archive-{label}-{}-{nanos}-{sequence}",
            std::process::id()
        ));
        fs::create_dir_all(&path).expect("create temp dir");
        path
    }

    #[test]
    fn compress_entries_rejects_duplicate_basenames_for_zip_and_tar_gz() {
        let root = unique_archive_temp_dir("dup-basenames");
        let directory_a = root.join("a");
        let directory_b = root.join("b");
        fs::create_dir_all(&directory_a).expect("create a");
        fs::create_dir_all(&directory_b).expect("create b");

        let file_a = directory_a.join("notes.txt");
        let file_b = directory_b.join("notes.txt");
        fs::write(&file_a, "from-a").expect("write a/notes.txt");
        fs::write(&file_b, "from-b").expect("write b/notes.txt");

        let cancel = AtomicBool::new(false);
        let zip_target = root.join("dup.zip");
        let zip_result = compress_entries(
            &[
                file_a.to_string_lossy().into_owned(),
                file_b.to_string_lossy().into_owned(),
            ],
            zip_target.to_str().expect("utf8 zip"),
            Some("zip"),
            &cancel,
            &mut JobProgress::disabled(),
        );
        assert!(
            matches!(zip_result, Err(IpcError::SystemFsConflict)),
            "duplicate basenames in zip must fail with SystemFsConflict, got: {zip_result:?}"
        );
        assert!(
            !path_exists_no_follow(&zip_target),
            "failed zip must not create output archive"
        );

        let tar_target = root.join("dup.tar.gz");
        let tar_result = compress_entries(
            &[
                file_a.to_string_lossy().into_owned(),
                file_b.to_string_lossy().into_owned(),
            ],
            tar_target.to_str().expect("utf8 tar.gz"),
            Some("tar.gz"),
            &cancel,
            &mut JobProgress::disabled(),
        );
        assert!(
            matches!(tar_result, Err(IpcError::SystemFsConflict)),
            "duplicate basenames in tar.gz must fail with SystemFsConflict, got: {tar_result:?}"
        );
        assert!(
            !path_exists_no_follow(&tar_target),
            "failed tar.gz must not create output archive"
        );

        let same_path_result = compress_entries(
            &[
                file_a.to_string_lossy().into_owned(),
                file_a.to_string_lossy().into_owned(),
            ],
            zip_target.to_str().expect("utf8 zip"),
            Some("zip"),
            &cancel,
            &mut JobProgress::disabled(),
        );
        assert!(
            matches!(same_path_result, Err(IpcError::SystemFsConflict)),
            "repeated source path must fail with SystemFsConflict"
        );

        let item_dir = directory_a.join("shared");
        let item_file = directory_b.join("shared");
        fs::create_dir_all(&item_dir).expect("create colliding dir");
        fs::write(&item_file, "file").expect("create colliding file");
        let dir_file_collision = compress_entries(
            &[
                item_dir.to_string_lossy().into_owned(),
                item_file.to_string_lossy().into_owned(),
            ],
            zip_target.to_str().expect("utf8 zip"),
            Some("zip"),
            &cancel,
            &mut JobProgress::disabled(),
        );
        assert!(
            matches!(dir_file_collision, Err(IpcError::SystemFsConflict)),
            "directory and file sharing root basename must fail with SystemFsConflict"
        );

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn collect_archive_entries_enforces_directory_entry_cap_and_cancellation() {
        let root = unique_archive_temp_dir("bounded-dir");
        let source_dir = root.join("folder");
        fs::create_dir_all(&source_dir).expect("create folder");
        for index in 0..4_usize {
            fs::write(source_dir.join(format!("file-{index}.txt")), "payload")
                .expect("write fixture file");
        }

        let cancel = AtomicBool::new(false);
        let source_arg = vec![source_dir.to_string_lossy().into_owned()];

        let (exact_fit, exact_bytes) = collect_archive_entries_with_limit(
            &source_arg,
            &cancel,
            &mut JobProgress::disabled(),
            5,
        )
        .expect("1 directory + 4 files fits exact limit of 5");
        assert_eq!(exact_fit.len(), 5);
        assert_eq!(exact_bytes, 4 * 7);

        fs::write(source_dir.join("file-4.txt"), "overflow").expect("write 5th file");
        let overflow = collect_archive_entries_with_limit(
            &source_arg,
            &cancel,
            &mut JobProgress::disabled(),
            5,
        );
        assert!(
            matches!(overflow, Err(IpcError::SystemFsOperationFailed)),
            "1 directory + 5 files must fail immediately against limit 5"
        );

        let cancelled = AtomicBool::new(true);
        let mut disabled_progress = JobProgress::disabled();
        let mut state = ArchiveCollectionState {
            cancel_flag: &cancelled,
            collected: Vec::new(),
            max_entries: 10,
            progress: &mut disabled_progress,
            seen_archive_names: BTreeSet::new(),
            stack: Vec::new(),
            total_bytes: 0,
        };
        let cancel_result = push_directory_archive_children(&source_dir, "folder", &mut state);
        assert!(
            matches!(cancel_result, Err(IpcError::SystemFsJobCancelled)),
            "push_directory_archive_children must honor cancel_flag"
        );
        assert!(
            state.stack.is_empty(),
            "cancelled directory scan must not enqueue children"
        );

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn compress_entries_must_not_delete_or_fail_on_colliding_temp_archive_name() {
        let root = unique_archive_temp_dir("temp-collision");
        let source = root.join("note.txt");
        fs::write(&source, "hello").expect("write source");

        let process_id = std::process::id();
        let start = TEMP_ARCHIVE_COUNTER.load(Ordering::Relaxed);
        let mut planted = Vec::new();
        for sequence in start..start + 16 {
            let pre_existing =
                root.join(format!(".stratomicon-archive-{process_id}-{sequence}.tmp"));
            fs::write(&pre_existing, "precious-existing").expect("plant colliding file");
            planted.push(pre_existing);
        }

        let target = root.join("out.zip");
        let cancel = AtomicBool::new(false);
        let result = compress_entries(
            &[source.to_string_lossy().into_owned()],
            target.to_str().expect("utf8 target"),
            Some("zip"),
            &cancel,
            &mut JobProgress::disabled(),
        );
        assert!(
            result.is_ok(),
            "compress_entries must allocate a non-colliding temp file: {result:?}"
        );
        let tar_target = root.join("out.tar.gz");
        let tar_result = compress_entries(
            &[source.to_string_lossy().into_owned()],
            tar_target.to_str().expect("utf8 tar target"),
            Some("tar.gz"),
            &cancel,
            &mut JobProgress::disabled(),
        );
        assert!(
            tar_result.is_ok(),
            "tar.gz compress_entries must also allocate a non-colliding temp file: {tar_result:?}"
        );
        assert!(
            planted.iter().all(|path| path.is_file()),
            "compress_entries must never delete a pre-existing file it did not create"
        );
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn compress_entries_rejects_invalid_target_archive_filename_segment_up_front() {
        let root = unique_archive_temp_dir("invalid-target-segment");
        let source = root.join("note.txt");
        fs::write(&source, "hello").expect("write source");

        let oversized_name = format!("{}.zip", "a".repeat(260));
        let oversized_target = root.join(oversized_name);
        let cancel = AtomicBool::new(false);
        let result = compress_entries(
            &[source.to_string_lossy().into_owned()],
            oversized_target.to_str().expect("utf8 target"),
            Some("zip"),
            &cancel,
            &mut JobProgress::disabled(),
        );
        assert!(
            matches!(result, Err(IpcError::SystemFsInvalidPath)),
            "oversized target filename must fail up-front with SystemFsInvalidPath, got: {result:?}"
        );

        #[cfg(windows)]
        for forbidden_name in ["CON", "out.zip ", "out.zip:ads"] {
            let forbidden_target = root.join(forbidden_name);
            let forbidden_result = compress_entries(
                &[source.to_string_lossy().into_owned()],
                forbidden_target.to_str().expect("utf8 target"),
                Some("zip"),
                &cancel,
                &mut JobProgress::disabled(),
            );
            assert!(
                matches!(forbidden_result, Err(IpcError::SystemFsInvalidPath)),
                "forbidden Windows archive name `{forbidden_name}` must fail with SystemFsInvalidPath, got: {forbidden_result:?}"
            );
        }

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn publish_archive_no_overwrite_preserves_existing_target_and_limits_rename_fallback() {
        let root = unique_archive_temp_dir("publish-no-overwrite");

        // 1. Atomic hard-link path succeeds and unlinks temp file.
        let temp_ok = root.join("temp-ok.tmp");
        let target_ok = root.join("ok.zip");
        fs::write(&temp_ok, "zip-ok").expect("write temp ok");
        publish_archive_no_overwrite_with_linker(&temp_ok, &target_ok, |src, dst| {
            fs::hard_link(src, dst)
        })
        .expect("hard-link publish must succeed");
        assert!(!path_exists_no_follow(&temp_ok));
        assert_eq!(
            fs::read_to_string(&target_ok).expect("read target"),
            "zip-ok"
        );

        // 2. Concurrent target creation fails with SystemFsConflict without overwriting target.
        let temp_conflict = root.join("temp-conflict.tmp");
        fs::write(&temp_conflict, "new-data").expect("write temp conflict");
        let conflict =
            publish_archive_no_overwrite_with_linker(&temp_conflict, &target_ok, |src, dst| {
                fs::hard_link(src, dst)
            });
        assert!(
            matches!(conflict, Err(IpcError::SystemFsConflict)),
            "existing target must trigger SystemFsConflict, got: {conflict:?}"
        );
        assert!(!path_exists_no_follow(&temp_conflict));
        assert_eq!(
            fs::read_to_string(&target_ok).expect("existing target preserved"),
            "zip-ok"
        );

        // 3. CrossesDevices / Unsupported fall back cleanly to rename when target is absent.
        for fallback_kind in [ErrorKind::CrossesDevices, ErrorKind::Unsupported] {
            let temp_fb = root.join(format!("temp-{fallback_kind:?}.tmp"));
            let target_fb = root.join(format!("target-{fallback_kind:?}.zip"));
            fs::write(&temp_fb, "fallback-ok").expect("write temp fallback");
            publish_archive_no_overwrite_with_linker(&temp_fb, &target_fb, |_, _| {
                Err(std::io::Error::from(fallback_kind))
            })
            .expect("fallback rename must succeed");
            assert!(!path_exists_no_follow(&temp_fb));
            assert_eq!(
                fs::read_to_string(&target_fb).expect("read fallback target"),
                "fallback-ok"
            );
        }

        // 4. PermissionDenied does not fall back to rename and cleans up temp.
        let temp_denied = root.join("temp-denied.tmp");
        let target_denied = root.join("denied.zip");
        fs::write(&temp_denied, "denied").expect("write temp denied");
        let denied =
            publish_archive_no_overwrite_with_linker(&temp_denied, &target_denied, |_, _| {
                Err(std::io::Error::from(ErrorKind::PermissionDenied))
            });
        assert!(matches!(denied, Err(IpcError::SystemFsOperationFailed)));
        assert!(!path_exists_no_follow(&temp_denied));
        assert!(!path_exists_no_follow(&target_denied));

        #[cfg(unix)]
        {
            use std::os::unix::fs::symlink;
            let real_dir = root.join("real-out");
            let linked_parent = root.join("linked-out");
            let source_file = root.join("src.txt");
            fs::create_dir_all(&real_dir).expect("create real out dir");
            fs::write(&source_file, "payload").expect("write src");
            symlink(&real_dir, &linked_parent).expect("create symlink parent");

            let cancel = AtomicBool::new(false);
            let symlink_parent_result = compress_entries(
                &[source_file.to_string_lossy().into_owned()],
                linked_parent
                    .join("out.zip")
                    .to_str()
                    .expect("utf8 symlink target"),
                Some("zip"),
                &cancel,
                &mut JobProgress::disabled(),
            );
            assert!(
                matches!(symlink_parent_result, Err(IpcError::SystemFsInvalidPath)),
                "symlinked archive parent directory must be rejected via open_verified_directory"
            );
        }

        let _ = fs::remove_dir_all(&root);
    }
}
