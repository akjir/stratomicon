// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Desktop-only `context.systemFs` host capability backend (`STRAT-PLUGIN 0.3.0`).
//!
//! All operations execute exclusively through Tauri desktop IPC after `CoreApi` verifies
//! hash-pinned plugin host-permission approvals. Android mobile targets compile cleanly via
//! explicit [`IpcError::SystemFsUnavailable`] stubs.

#[cfg(not(target_os = "android"))]
mod archive_ops;
#[cfg(not(target_os = "android"))]
mod launch_ops;
#[cfg(not(target_os = "android"))]
mod read_ops;
mod shared;
#[cfg(not(target_os = "android"))]
mod trash_ops;
#[cfg(not(target_os = "android"))]
mod write_ops;

use std::collections::BTreeSet;
use std::sync::atomic::AtomicBool;

use stratomicon_core::PluginPermission;
use tauri::AppHandle;

use crate::dto::{
    SystemAppInfoDto, SystemDirListingDto, SystemFsBatchOutcomeDto, SystemFsCapabilitiesDto,
    SystemFsCompressOptionsDto, SystemFsEntryDto, SystemFsSearchOptionsDto,
    SystemFsTransferOptionsDto, SystemPlaceEntryDto, SystemTrashEntryDto,
};
use crate::error::IpcError;

pub use shared::{build_capabilities, JobLease, SystemFsRuntime};

/// Compresses selected OS entries into a `.zip` or `.tar.gz` archive on desktop targets.
///
/// # Errors
///
/// Returns [`IpcError::SystemFsUnavailable`] on Android or [`IpcError`] on validation/I/O failure.
#[cfg(not(target_os = "android"))]
pub fn compress_entries(
    paths: &[String],
    target_archive_path: &str,
    options: &SystemFsCompressOptionsDto,
    cancel_flag: &AtomicBool,
) -> Result<SystemFsEntryDto, IpcError> {
    archive_ops::compress_entries(
        paths,
        target_archive_path,
        options.format.as_deref(),
        cancel_flag,
    )
}

/// Mobile stub rejecting archive compression on Android.
///
/// # Errors
///
/// Always returns [`IpcError::SystemFsUnavailable`].
#[cfg(target_os = "android")]
pub fn compress_entries(
    _paths: &[String],
    _target_archive_path: &str,
    _options: &SystemFsCompressOptionsDto,
    _cancel_flag: &AtomicBool,
) -> Result<SystemFsEntryDto, IpcError> {
    Err(IpcError::SystemFsUnavailable)
}

/// Recursively copies OS files and directories into `target_dir` without following symlinks.
///
/// # Errors
///
/// Returns [`IpcError`] when validation, policy parsing, cancellation, or I/O fails.
#[cfg(not(target_os = "android"))]
pub fn copy_entries(
    source_paths: &[String],
    target_dir: &str,
    options: &SystemFsTransferOptionsDto,
    cancel_flag: &AtomicBool,
) -> Result<Vec<SystemFsBatchOutcomeDto>, IpcError> {
    let policy = shared::ConflictPolicy::parse(options.conflict_policy.as_deref())?;
    write_ops::copy_entries(source_paths, target_dir, policy, cancel_flag)
}

/// Mobile stub rejecting system filesystem copy on Android.
///
/// # Errors
///
/// Always returns [`IpcError::SystemFsUnavailable`].
#[cfg(target_os = "android")]
pub fn copy_entries(
    _source_paths: &[String],
    _target_dir: &str,
    _options: &SystemFsTransferOptionsDto,
    _cancel_flag: &AtomicBool,
) -> Result<Vec<SystemFsBatchOutcomeDto>, IpcError> {
    Err(IpcError::SystemFsUnavailable)
}

/// Creates a new child directory under `parent_path`.
///
/// # Errors
///
/// Returns [`IpcError`] on invalid arguments, collision, or I/O failure.
#[cfg(not(target_os = "android"))]
pub fn create_directory(parent_path: &str, name: &str) -> Result<SystemFsEntryDto, IpcError> {
    write_ops::create_directory(parent_path, name)
}

/// Mobile stub rejecting system directory creation on Android.
///
/// # Errors
///
/// Always returns [`IpcError::SystemFsUnavailable`].
#[cfg(target_os = "android")]
pub fn create_directory(_parent_path: &str, _name: &str) -> Result<SystemFsEntryDto, IpcError> {
    Err(IpcError::SystemFsUnavailable)
}

/// Creates a new empty file under `parent_path` without overwriting existing entries.
///
/// # Errors
///
/// Returns [`IpcError`] on invalid arguments, collision, or I/O failure.
#[cfg(not(target_os = "android"))]
pub fn create_file(parent_path: &str, name: &str) -> Result<SystemFsEntryDto, IpcError> {
    write_ops::create_file(parent_path, name)
}

/// Mobile stub rejecting system file creation on Android.
///
/// # Errors
///
/// Always returns [`IpcError::SystemFsUnavailable`].
#[cfg(target_os = "android")]
pub fn create_file(_parent_path: &str, _name: &str) -> Result<SystemFsEntryDto, IpcError> {
    Err(IpcError::SystemFsUnavailable)
}

/// Permanently deletes OS files, symlinks, and directory trees without following symlinks.
///
/// # Errors
///
/// Returns [`IpcError`] on invalid/root paths, cancellation, or I/O failure.
#[cfg(not(target_os = "android"))]
pub fn delete_permanently(paths: &[String], cancel_flag: &AtomicBool) -> Result<(), IpcError> {
    write_ops::delete_permanently(paths, cancel_flag)
}

/// Mobile stub rejecting permanent system deletion on Android.
///
/// # Errors
///
/// Always returns [`IpcError::SystemFsUnavailable`].
#[cfg(target_os = "android")]
pub fn delete_permanently(_paths: &[String], _cancel_flag: &AtomicBool) -> Result<(), IpcError> {
    Err(IpcError::SystemFsUnavailable)
}

/// Permanently empties the desktop OS Trash / Recycle Bin.
///
/// # Errors
///
/// Returns [`IpcError`] on Android or Trash backend failure.
#[cfg(not(target_os = "android"))]
pub fn empty_trash() -> Result<(), IpcError> {
    trash_ops::empty_trash()
}

/// Mobile stub rejecting OS Trash empty on Android.
///
/// # Errors
///
/// Always returns [`IpcError::SystemFsUnavailable`].
#[cfg(target_os = "android")]
pub fn empty_trash() -> Result<(), IpcError> {
    Err(IpcError::SystemFsUnavailable)
}

/// Returns capability flags reflecting OS support and currently approved plugin permissions.
#[must_use]
pub fn get_capabilities(approved: &BTreeSet<PluginPermission>) -> SystemFsCapabilitiesDto {
    build_capabilities(approved)
}

/// Lists immediate children of an OS directory bounded by `MAX_DIR_ENTRIES`.
///
/// # Errors
///
/// Returns [`IpcError`] on invalid/missing path or I/O failure.
#[cfg(not(target_os = "android"))]
pub fn list_directory(
    raw_path: &str,
    include_hidden: bool,
) -> Result<SystemDirListingDto, IpcError> {
    read_ops::list_directory(raw_path, include_hidden)
}

/// Mobile stub rejecting system directory listing on Android.
///
/// # Errors
///
/// Always returns [`IpcError::SystemFsUnavailable`].
#[cfg(target_os = "android")]
pub fn list_directory(
    _raw_path: &str,
    _include_hidden: bool,
) -> Result<SystemDirListingDto, IpcError> {
    Err(IpcError::SystemFsUnavailable)
}

/// Lists desktop applications registered to open `raw_path`.
///
/// # Errors
///
/// Returns [`IpcError`] on invalid/missing path or Android.
#[cfg(not(target_os = "android"))]
pub fn list_open_with_apps(raw_path: &str) -> Result<Vec<SystemAppInfoDto>, IpcError> {
    launch_ops::list_open_with_apps(raw_path)
}

/// Mobile stub rejecting OS app listing on Android.
///
/// # Errors
///
/// Always returns [`IpcError::SystemFsUnavailable`].
#[cfg(target_os = "android")]
pub fn list_open_with_apps(_raw_path: &str) -> Result<Vec<SystemAppInfoDto>, IpcError> {
    Err(IpcError::SystemFsUnavailable)
}

/// Lists desktop places (Home, Known Folders, drives, and mounts).
///
/// # Errors
///
/// Returns [`IpcError::SystemFsUnavailable`] on Android.
#[cfg(not(target_os = "android"))]
pub fn list_places() -> Result<Vec<SystemPlaceEntryDto>, IpcError> {
    Ok(read_ops::list_places())
}

/// Mobile stub rejecting system places listing on Android.
///
/// # Errors
///
/// Always returns [`IpcError::SystemFsUnavailable`].
#[cfg(target_os = "android")]
pub fn list_places() -> Result<Vec<SystemPlaceEntryDto>, IpcError> {
    Err(IpcError::SystemFsUnavailable)
}

/// Lists bounded OS recent files (`<= 200`).
///
/// # Errors
///
/// Returns [`IpcError::SystemFsUnavailable`] on Android.
#[cfg(not(target_os = "android"))]
pub fn list_recents(limit: Option<usize>) -> Result<Vec<SystemFsEntryDto>, IpcError> {
    Ok(read_ops::list_recents(limit))
}

/// Mobile stub rejecting recent files listing on Android.
///
/// # Errors
///
/// Always returns [`IpcError::SystemFsUnavailable`].
#[cfg(target_os = "android")]
pub fn list_recents(_limit: Option<usize>) -> Result<Vec<SystemFsEntryDto>, IpcError> {
    Err(IpcError::SystemFsUnavailable)
}

/// Lists OS Trash / Recycle Bin entries.
///
/// # Errors
///
/// Returns [`IpcError`] on Android or Trash backend failure.
#[cfg(not(target_os = "android"))]
pub fn list_trash() -> Result<Vec<SystemTrashEntryDto>, IpcError> {
    trash_ops::list_trash()
}

/// Mobile stub rejecting OS Trash listing on Android.
///
/// # Errors
///
/// Always returns [`IpcError::SystemFsUnavailable`].
#[cfg(target_os = "android")]
pub fn list_trash() -> Result<Vec<SystemTrashEntryDto>, IpcError> {
    Err(IpcError::SystemFsUnavailable)
}

/// Moves OS files and directories into `target_dir` with conflict policy handling.
///
/// # Errors
///
/// Returns [`IpcError`] when validation, policy parsing, cancellation, or I/O fails.
#[cfg(not(target_os = "android"))]
pub fn move_entries(
    source_paths: &[String],
    target_dir: &str,
    options: &SystemFsTransferOptionsDto,
    cancel_flag: &AtomicBool,
) -> Result<Vec<SystemFsBatchOutcomeDto>, IpcError> {
    let policy = shared::ConflictPolicy::parse(options.conflict_policy.as_deref())?;
    write_ops::move_entries(source_paths, target_dir, policy, cancel_flag)
}

/// Mobile stub rejecting system filesystem moves on Android.
///
/// # Errors
///
/// Always returns [`IpcError::SystemFsUnavailable`].
#[cfg(target_os = "android")]
pub fn move_entries(
    _source_paths: &[String],
    _target_dir: &str,
    _options: &SystemFsTransferOptionsDto,
    _cancel_flag: &AtomicBool,
) -> Result<Vec<SystemFsBatchOutcomeDto>, IpcError> {
    Err(IpcError::SystemFsUnavailable)
}

/// Opens the user's preferred desktop terminal emulator in `directory_path`.
///
/// # Errors
///
/// Returns [`IpcError`] when path validation fails or terminal launch fails.
#[cfg(not(target_os = "android"))]
pub fn open_terminal(directory_path: &str) -> Result<(), IpcError> {
    launch_ops::open_terminal(directory_path)
}

/// Mobile stub rejecting terminal launch on Android.
///
/// # Errors
///
/// Always returns [`IpcError::SystemFsUnavailable`].
#[cfg(target_os = "android")]
pub fn open_terminal(_directory_path: &str) -> Result<(), IpcError> {
    Err(IpcError::SystemFsUnavailable)
}

/// Opens `raw_path` using the OS default app or an explicitly chosen desktop application.
///
/// # Errors
///
/// Returns [`IpcError`] when validation fails, the app is missing, or launch fails.
#[cfg(not(target_os = "android"))]
pub fn open_with_app(
    raw_path: &str,
    app_id: Option<&str>,
    app_handle: &AppHandle,
) -> Result<(), IpcError> {
    launch_ops::open_with_app(raw_path, app_id, app_handle)
}

/// Mobile stub rejecting explicit app launch on Android.
///
/// # Errors
///
/// Always returns [`IpcError::SystemFsUnavailable`].
#[cfg(target_os = "android")]
pub fn open_with_app(
    _raw_path: &str,
    _app_id: Option<&str>,
    _app_handle: &AppHandle,
) -> Result<(), IpcError> {
    Err(IpcError::SystemFsUnavailable)
}

/// Renames one OS entry in place without overwriting colliding siblings.
///
/// # Errors
///
/// Returns [`IpcError`] on invalid arguments, missing source, collision, or I/O failure.
#[cfg(not(target_os = "android"))]
pub fn rename_entry(raw_path: &str, new_name: &str) -> Result<SystemFsEntryDto, IpcError> {
    write_ops::rename_entry(raw_path, new_name)
}

/// Mobile stub rejecting system rename on Android.
///
/// # Errors
///
/// Always returns [`IpcError::SystemFsUnavailable`].
#[cfg(target_os = "android")]
pub fn rename_entry(_raw_path: &str, _new_name: &str) -> Result<SystemFsEntryDto, IpcError> {
    Err(IpcError::SystemFsUnavailable)
}

/// Restores selected OS Trash entries back to their original paths.
///
/// # Errors
///
/// Returns [`IpcError`] on Android, missing IDs, collision, or Trash failure.
#[cfg(not(target_os = "android"))]
pub fn restore_trash_entries(ids: &[String]) -> Result<(), IpcError> {
    trash_ops::restore_trash_entries(ids)
}

/// Mobile stub rejecting Trash restoration on Android.
///
/// # Errors
///
/// Always returns [`IpcError::SystemFsUnavailable`].
#[cfg(target_os = "android")]
pub fn restore_trash_entries(_ids: &[String]) -> Result<(), IpcError> {
    Err(IpcError::SystemFsUnavailable)
}

/// Runs a bounded, cancelable recursive search under `raw_root`.
///
/// # Errors
///
/// Returns [`IpcError`] on invalid/missing root, cancellation, or Android.
#[cfg(not(target_os = "android"))]
pub fn search_directory(
    raw_root: &str,
    options: &SystemFsSearchOptionsDto,
    cancel_flag: &AtomicBool,
) -> Result<Vec<SystemFsEntryDto>, IpcError> {
    read_ops::search_directory(raw_root, options, cancel_flag)
}

/// Mobile stub rejecting system directory search on Android.
///
/// # Errors
///
/// Always returns [`IpcError::SystemFsUnavailable`].
#[cfg(target_os = "android")]
pub fn search_directory(
    _raw_root: &str,
    _options: &SystemFsSearchOptionsDto,
    _cancel_flag: &AtomicBool,
) -> Result<Vec<SystemFsEntryDto>, IpcError> {
    Err(IpcError::SystemFsUnavailable)
}

/// Toggles POSIX executable bits on Linux (`IpcError::SystemFsUnsupported` on Windows/Android).
///
/// # Errors
///
/// Returns [`IpcError`] on unsupported platform, invalid path, or permission failure.
#[cfg(not(target_os = "android"))]
pub fn set_executable(raw_path: &str, executable: bool) -> Result<SystemFsEntryDto, IpcError> {
    write_ops::set_executable(raw_path, executable)
}

/// Mobile stub rejecting `setExecutable` on Android.
///
/// # Errors
///
/// Always returns [`IpcError::SystemFsUnavailable`].
#[cfg(target_os = "android")]
pub fn set_executable(_raw_path: &str, _executable: bool) -> Result<SystemFsEntryDto, IpcError> {
    Err(IpcError::SystemFsUnavailable)
}

/// Returns normalized metadata for one OS entry without following symlinks.
///
/// # Errors
///
/// Returns [`IpcError`] on invalid/missing path or Android.
#[cfg(not(target_os = "android"))]
pub fn stat_path(raw_path: &str) -> Result<SystemFsEntryDto, IpcError> {
    read_ops::stat_path(raw_path)
}

/// Mobile stub rejecting `statPath` on Android.
///
/// # Errors
///
/// Always returns [`IpcError::SystemFsUnavailable`].
#[cfg(target_os = "android")]
pub fn stat_path(_raw_path: &str) -> Result<SystemFsEntryDto, IpcError> {
    Err(IpcError::SystemFsUnavailable)
}

/// Moves validated paths into the desktop OS Trash / Recycle Bin.
///
/// # Errors
///
/// Returns [`IpcError`] on invalid/root paths, missing files, or Trash failure.
#[cfg(not(target_os = "android"))]
pub fn trash_entries(paths: &[String]) -> Result<(), IpcError> {
    trash_ops::trash_entries(paths)
}

/// Mobile stub rejecting OS Trash moves on Android.
///
/// # Errors
///
/// Always returns [`IpcError::SystemFsUnavailable`].
#[cfg(target_os = "android")]
pub fn trash_entries(_paths: &[String]) -> Result<(), IpcError> {
    Err(IpcError::SystemFsUnavailable)
}

#[cfg(all(test, not(target_os = "android")))]
mod tests {
    use std::fs;
    use std::path::{Path, PathBuf};
    use std::sync::atomic::AtomicBool;
    use std::sync::Arc;
    use std::time::{SystemTime, UNIX_EPOCH};

    use super::*;

    fn unique_temp_dir(label: &str) -> Result<PathBuf, Box<dyn std::error::Error>> {
        let nanos = SystemTime::now().duration_since(UNIX_EPOCH)?.as_nanos();
        let path = std::env::temp_dir().join(format!(
            "stratomicon-sysfs-{label}-{}-{nanos}",
            std::process::id()
        ));
        fs::create_dir_all(&path)?;
        Ok(path)
    }

    #[test]
    fn path_and_segment_validators_reject_traversal_nul_and_bidi_characters() {
        for invalid_path in [
            "",
            "relative/path",
            "/tmp/../etc/passwd",
            "/tmp/has\0nul",
            "/tmp/has\u{202E}bidi",
            "/tmp/has\nnewline",
        ] {
            assert!(matches!(
                shared::validate_system_path(invalid_path),
                Err(IpcError::SystemFsInvalidPath)
            ));
        }
        for invalid_segment in ["", ".", "..", "a/b", "a\\b", "bad\0name", "bad\u{202E}name"] {
            assert!(matches!(
                shared::validate_single_segment(invalid_segment),
                Err(IpcError::SystemFsInvalidPath)
            ));
        }
    }

    #[test]
    fn desktop_crud_copy_conflict_policies_and_delete_work_end_to_end() {
        let root = unique_temp_dir("crud").expect("temp dir");
        let root_str = root.to_str().expect("utf8 root");
        let cancel = AtomicBool::new(false);

        let folder_a = create_directory(root_str, "Alpha").expect("create Alpha");
        assert!(folder_a.is_dir);
        let folder_b = create_directory(root_str, "Beta").expect("create Beta");
        let file_one = create_file(&folder_a.path, "report.txt").expect("create report.txt");
        fs::write(&file_one.path, "hello desktop system fs").expect("write report.txt");

        assert!(matches!(
            create_file(&folder_a.path, "report.txt"),
            Err(IpcError::SystemFsConflict)
        ));

        let listing = list_directory(&folder_a.path, false).expect("list Alpha");
        assert_eq!(listing.entries.len(), 1);
        assert_eq!(listing.entries[0].name, "report.txt");
        assert_eq!(listing.entries[0].mime_type, "text/plain; charset=utf-8");

        let copy_first = copy_entries(
            std::slice::from_ref(&file_one.path),
            &folder_b.path,
            &SystemFsTransferOptionsDto::default(),
            &cancel,
        )
        .expect("initial copy");
        assert_eq!(copy_first[0].status, "ok");

        let copy_fail = copy_entries(
            std::slice::from_ref(&file_one.path),
            &folder_b.path,
            &SystemFsTransferOptionsDto {
                conflict_policy: Some("fail".to_owned()),
                job_id: None,
            },
            &cancel,
        )
        .expect("fail conflict copy returns outcome");
        assert_eq!(copy_fail[0].status, "error");
        assert_eq!(
            copy_fail[0].error_code.as_deref(),
            Some("system_fs_conflict")
        );

        let copy_rename = copy_entries(
            std::slice::from_ref(&file_one.path),
            &folder_b.path,
            &SystemFsTransferOptionsDto {
                conflict_policy: Some("rename".to_owned()),
                job_id: None,
            },
            &cancel,
        )
        .expect("rename copy");
        assert_eq!(copy_rename[0].status, "ok");
        assert!(copy_rename[0]
            .destination_path
            .as_deref()
            .is_some_and(|dest| dest.ends_with("report (copy).txt")));

        let copy_skip = copy_entries(
            std::slice::from_ref(&file_one.path),
            &folder_b.path,
            &SystemFsTransferOptionsDto {
                conflict_policy: Some("skip".to_owned()),
                job_id: None,
            },
            &cancel,
        )
        .expect("skip copy");
        assert_eq!(copy_skip[0].status, "skipped");

        let renamed = rename_entry(&file_one.path, "summary.txt").expect("rename report.txt");
        assert_eq!(renamed.name, "summary.txt");

        delete_permanently(&[folder_b.path], &cancel).expect("delete Beta");
        assert!(!root.join("Beta").exists());

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn desktop_search_archive_and_job_cancellation_work_end_to_end() {
        let root = unique_temp_dir("search-archive").expect("temp dir");
        let root_str = root.to_str().expect("utf8 root");
        let cancel = AtomicBool::new(false);

        let folder_a = create_directory(root_str, "Alpha").expect("create Alpha");
        let file_one = create_file(&folder_a.path, "summary.txt").expect("create summary.txt");
        fs::write(&file_one.path, "archive payload text").expect("write summary.txt");

        let found = search_directory(
            root_str,
            &SystemFsSearchOptionsDto {
                extensions: vec!["txt".to_owned()],
                include_hidden: false,
                job_id: None,
                max_results: Some(50),
                query: "summary".to_owned(),
            },
            &cancel,
        )
        .expect("search summary");
        assert_eq!(found.len(), 1);
        assert_eq!(found[0].name, "summary.txt");

        let zip_target = root.join("bundle.zip");
        let zip_entry = compress_entries(
            std::slice::from_ref(&folder_a.path),
            zip_target.to_str().expect("utf8 zip"),
            &SystemFsCompressOptionsDto {
                format: Some("zip".to_owned()),
                job_id: None,
            },
            &cancel,
        )
        .expect("compress zip");
        assert!(zip_entry.size_bytes > 22);
        let zip_bytes = fs::read(&zip_target).expect("read zip bytes");
        assert_eq!(&zip_bytes[0..4], b"PK\x03\x04");

        let targz_target = root.join("bundle.tar.gz");
        let targz_entry = compress_entries(
            std::slice::from_ref(&folder_a.path),
            targz_target.to_str().expect("utf8 tar.gz"),
            &SystemFsCompressOptionsDto {
                format: Some("tar.gz".to_owned()),
                job_id: None,
            },
            &cancel,
        )
        .expect("compress tar.gz");
        assert!(targz_entry.size_bytes > 10);
        let gz_bytes = fs::read(&targz_target).expect("read gz bytes");
        assert_eq!(&gz_bytes[0..2], &[0x1F, 0x8B]);

        let runtime = Arc::new(SystemFsRuntime::new());
        let lease = runtime
            .register_job(Some("job-cancel-1"))
            .expect("register job");
        assert!(runtime.cancel_job("job-cancel-1").expect("cancel job"));
        assert!(matches!(
            search_directory(
                root_str,
                &SystemFsSearchOptionsDto::default(),
                lease.cancel_flag(),
            ),
            Err(IpcError::SystemFsJobCancelled)
        ));
        drop(lease);
        assert!(!runtime
            .cancel_job("job-cancel-1")
            .expect("dropped job absent"));

        let _ = fs::remove_dir_all(&root);
    }

    #[cfg(unix)]
    #[test]
    fn unix_symlink_non_traversal_and_chmod_executable_toggle_work_safely() {
        let root = unique_temp_dir("unix-symlink").expect("temp dir");
        let outside = unique_temp_dir("unix-outside").expect("outside dir");
        let outside_secret = outside.join("keep.txt");
        fs::write(&outside_secret, "do-not-delete").expect("write outside file");

        let inside_dir = root.join("Work");
        fs::create_dir_all(&inside_dir).expect("create Work");
        let link_path = inside_dir.join("escape-link");
        std::os::unix::fs::symlink(&outside, &link_path).expect("create symlink");

        let link_stat = stat_path(link_path.to_str().expect("utf8 link")).expect("stat symlink");
        assert!(link_stat.is_symlink);
        assert!(!link_stat.is_dir);
        assert!(link_stat.symlink_target.is_some());

        // Search must not traverse symlinked directory outside root.
        let cancel = AtomicBool::new(false);
        let search_hits = search_directory(
            root.to_str().expect("utf8 root"),
            &SystemFsSearchOptionsDto {
                query: "keep".to_owned(),
                ..SystemFsSearchOptionsDto::default()
            },
            &cancel,
        )
        .expect("search with symlink");
        assert!(search_hits.is_empty());

        // Recursive delete of Work removes symlink itself without touching outside target.
        delete_permanently(&[inside_dir.to_string_lossy().into_owned()], &cancel)
            .expect("delete Work");
        assert!(outside_secret.is_file());

        // Executable bit toggle on regular script.
        let script = root.join("run.sh");
        fs::write(&script, "#!/bin/sh\necho ok\n").expect("write script");
        let script_str = script.to_str().expect("utf8 script");
        let made_exec = set_executable(script_str, true).expect("chmod +x");
        assert!(made_exec.is_executable);
        let cleared_exec = set_executable(script_str, false).expect("chmod -x");
        assert!(!cleared_exec.is_executable);

        let _ = fs::remove_dir_all(&root);
        let _ = fs::remove_dir_all(&outside);
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn linux_xbel_and_desktop_exec_parsers_handle_spaces_and_quotes() {
        let sample_xbel = r#"<?xml version="1.0" encoding="UTF-8"?>
<xbel version="1.0">
  <bookmark href="file:///tmp/first%20file.txt" visited="2026-01-01T10:00:00Z"/>
  <bookmark href="file:///tmp/second.txt" visited="2026-01-02T12:00:00Z"/>
  <bookmark href="https://ignored.example/doc" visited="2026-01-03T12:00:00Z"/>
</xbel>"#;
        let parsed = read_ops::parse_recently_used_xbel(sample_xbel, 10);
        assert_eq!(parsed.len(), 2);
        assert_eq!(parsed[0], PathBuf::from("/tmp/second.txt"));
        assert_eq!(parsed[1], PathBuf::from("/tmp/first file.txt"));

        let tokens = launch_ops::tokenize_desktop_exec("\"/usr/bin/my editor\" --wait %F");
        assert_eq!(tokens, vec!["/usr/bin/my editor", "--wait", "%F"]);
        let expanded =
            launch_ops::expand_desktop_exec_args(&tokens[1..], Path::new("/tmp/a b.txt"));
        assert_eq!(expanded, vec!["--wait", "/tmp/a b.txt"]);
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn linux_desktop_mime_essence_strips_parameters_and_maps_common_types() {
        let cases = [
            ("notes.txt", "text/plain"),
            ("doc.nom", "text/plain"),
            ("readme.md", "text/plain"),
            ("config.json", "application/json"),
            ("index.html", "text/html"),
            ("app.js", "text/javascript"),
            ("style.css", "text/css"),
            ("photo.png", "image/png"),
            ("photo.webp", "image/webp"),
            ("song.mp3", "audio/mpeg"),
            ("clip.mp4", "video/mp4"),
            ("bundle.zip", "application/zip"),
            ("main.rs", "text/plain"),
            ("archive.bin", "application/octet-stream"),
        ];
        for (file_name, expected) in cases {
            assert_eq!(
                launch_ops::resolve_desktop_mime_essence(file_name),
                expected
            );
        }
    }
}
