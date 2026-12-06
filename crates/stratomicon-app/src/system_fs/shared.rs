// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Shared path validation, entry metadata normalization, job cancellation, and directory watching
//! primitives for the desktop `context.systemFs` backend.

use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

use stratomicon_core::{CoreApi, PluginPermission};
use stratomicon_library::{
    is_forbidden_control_or_bidi, mime_type_for_path, split_file_name_stem_extension,
    system_time_to_unix_ms,
};

use crate::dto::{SystemFsCapabilitiesDto, SystemFsEntryDto};
use crate::error::IpcError;

#[cfg(not(target_os = "android"))]
use notify::{Event, EventKind, RecommendedWatcher, RecursiveMode, Watcher};

/// Maximum archive entries packed in a single `compressEntries` call.
pub(super) const MAX_ARCHIVE_ENTRIES: usize = 20_000;

/// Maximum total uncompressed payload bytes packed by `compressEntries` (512 MiB).
pub(super) const MAX_ARCHIVE_INPUT_BYTES: u64 = 512 * 1024 * 1024;

/// Maximum active OS directory watchers registered simultaneously.
#[cfg(not(target_os = "android"))]
const MAX_ACTIVE_WATCHES: usize = 64;

/// Maximum batch source paths accepted in a single move, copy, delete, trash, or archive call.
pub(super) const MAX_BATCH_PATHS: usize = 10_000;

/// Maximum immediate children counted per directory during `listDirectory` metadata enrichment.
const MAX_CHILD_COUNT_SCAN: u64 = 1_000;

/// Maximum concurrent tracked cancelable jobs in [`SystemFsRuntime`].
const MAX_CONCURRENT_JOBS: usize = 64;

/// Maximum entries returned by `listDirectory` before setting `truncated = true`.
pub(super) const MAX_DIR_ENTRIES: usize = 10_000;

/// Maximum UTF-8 byte length permitted for a single filename or folder segment.
const MAX_FILENAME_BYTES: usize = 255;

/// Maximum UTF-8 byte length permitted for a caller-supplied job identifier.
const MAX_JOB_ID_BYTES: usize = 128;

/// Maximum recent file entries returned by `listRecents`.
pub(super) const MAX_RECENTS: usize = 200;

/// Maximum matched entries returned by `searchDirectory`.
pub(super) const MAX_SEARCH_RESULTS: usize = 2_000;

/// Maximum directories visited during a single `searchDirectory` traversal.
pub(super) const MAX_SEARCH_VISITED_DIRS: usize = 20_000;

/// Maximum UTF-8 byte length permitted for an absolute OS filesystem path argument.
const MAX_SYSTEM_PATH_BYTES: usize = 4_096;

/// Collision resolution strategy for batch file move and copy operations.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(super) enum ConflictPolicy {
    /// Fail the colliding item with `"system_fs_conflict"`.
    Fail,
    /// Overwrite an existing file target (existing directories still fail safely).
    Overwrite,
    /// Allocate a non-colliding sibling name such as `name (copy).ext`.
    Rename,
    /// Skip the colliding item and record `"skipped"` in the batch outcome.
    Skip,
}

impl ConflictPolicy {
    /// Parses an optional wire conflict-policy token (`"fail"`, `"rename"`, `"overwrite"`, `"skip"`).
    ///
    /// # Errors
    ///
    /// Returns [`IpcError::SystemFsInvalidPath`] when an unrecognized token is supplied.
    pub(super) fn parse(raw: Option<&str>) -> Result<Self, IpcError> {
        let Some(token) = raw.map(str::trim).filter(|value| !value.is_empty()) else {
            return Ok(Self::Fail);
        };
        match token {
            "fail" => Ok(Self::Fail),
            "overwrite" => Ok(Self::Overwrite),
            "rename" => Ok(Self::Rename),
            "skip" => Ok(Self::Skip),
            _ => Err(IpcError::SystemFsInvalidPath),
        }
    }
}

/// Active RAII lease keeping a cancelable job registered until the blocking task finishes.
pub struct JobLease {
    cancel_flag: Arc<AtomicBool>,
    job_id: String,
    runtime: Arc<SystemFsRuntime>,
}

impl JobLease {
    /// Returns the shared cancellation flag checked by long-running filesystem tasks.
    #[must_use]
    pub fn cancel_flag(&self) -> &Arc<AtomicBool> {
        &self.cancel_flag
    }
}

impl Drop for JobLease {
    fn drop(&mut self) {
        self.runtime.unregister_job(&self.job_id);
    }
}

/// Active OS directory watcher entry owned by a single plugin.
#[cfg(not(target_os = "android"))]
struct ActiveWatch {
    plugin_id: String,
    _watcher: RecommendedWatcher,
}

/// Off-lock runtime managing cancelable desktop System-FS jobs and active OS directory watches.
pub struct SystemFsRuntime {
    job_counter: AtomicU64,
    jobs: Mutex<BTreeMap<String, Arc<AtomicBool>>>,
    #[cfg(not(target_os = "android"))]
    watch_counter: AtomicU64,
    #[cfg(not(target_os = "android"))]
    watches: Mutex<BTreeMap<String, ActiveWatch>>,
}

impl SystemFsRuntime {
    /// Creates an empty desktop System-FS job and watcher runtime.
    #[must_use]
    pub fn new() -> Self {
        Self {
            job_counter: AtomicU64::new(1),
            jobs: Mutex::new(BTreeMap::new()),
            #[cfg(not(target_os = "android"))]
            watch_counter: AtomicU64::new(1),
            #[cfg(not(target_os = "android"))]
            watches: Mutex::new(BTreeMap::new()),
        }
    }

    /// Signals cancellation for an active job identifier, returning true if the job existed.
    ///
    /// # Errors
    ///
    /// Returns [`IpcError::StateUnavailable`] if the job registry lock is poisoned.
    pub fn cancel_job(&self, raw_job_id: &str) -> Result<bool, IpcError> {
        let Some(job_id) = validate_job_id(Some(raw_job_id))? else {
            return Err(IpcError::SystemFsInvalidPath);
        };
        let jobs = self.jobs.lock().map_err(|_| IpcError::StateUnavailable)?;
        let Some(flag) = jobs.get(&job_id) else {
            return Ok(false);
        };
        flag.store(true, Ordering::SeqCst);
        Ok(true)
    }

    /// Registers a cancelable job and returns an RAII [`JobLease`] that unregisters it on drop.
    ///
    /// # Errors
    ///
    /// Returns [`IpcError`] when the job ID is invalid, duplicate, or concurrency capacity is full.
    pub fn register_job(
        self: &Arc<Self>,
        requested_id: Option<&str>,
    ) -> Result<JobLease, IpcError> {
        let custom_id = validate_job_id(requested_id)?;
        let mut jobs = self.jobs.lock().map_err(|_| IpcError::StateUnavailable)?;
        if jobs.len() >= MAX_CONCURRENT_JOBS {
            return Err(IpcError::SystemFsOperationFailed);
        }
        let job_id = if let Some(explicit) = custom_id {
            if jobs.contains_key(&explicit) {
                return Err(IpcError::SystemFsConflict);
            }
            explicit
        } else {
            let sequence = self.job_counter.fetch_add(1, Ordering::Relaxed);
            format!("sysfs-job-{sequence}")
        };
        let cancel_flag = Arc::new(AtomicBool::new(false));
        jobs.insert(job_id.clone(), Arc::clone(&cancel_flag));
        Ok(JobLease {
            cancel_flag,
            job_id,
            runtime: Arc::clone(self),
        })
    }

    /// Stops and removes all directory watchers currently registered for `plugin_id`.
    pub fn unwatch_all_for_plugin(&self, plugin_id: &str) {
        #[cfg(not(target_os = "android"))]
        if let Ok(mut watches) = self.watches.lock() {
            watches.retain(|_, active| active.plugin_id != plugin_id);
        }
        #[cfg(target_os = "android")]
        let _ = plugin_id;
    }

    /// Stops and removes one watcher belonging to `plugin_id`, returning true if it existed.
    ///
    /// # Errors
    ///
    /// Returns [`IpcError`] on Android or if the watcher registry lock is poisoned.
    #[cfg(not(target_os = "android"))]
    pub fn unwatch_directory(&self, plugin_id: &str, watch_id: &str) -> Result<bool, IpcError> {
        let trimmed = watch_id.trim();
        if trimmed.is_empty() || trimmed.chars().any(is_forbidden_control_or_bidi) {
            return Err(IpcError::SystemFsInvalidPath);
        }
        let mut watches = self
            .watches
            .lock()
            .map_err(|_| IpcError::StateUnavailable)?;
        let owned = watches
            .get(trimmed)
            .is_some_and(|active| active.plugin_id == plugin_id);
        if owned {
            watches.remove(trimmed);
            Ok(true)
        } else {
            Ok(false)
        }
    }

    /// Mobile stub rejecting OS directory watch removal on Android.
    ///
    /// # Errors
    ///
    /// Always returns [`IpcError::SystemFsUnavailable`].
    #[cfg(target_os = "android")]
    pub fn unwatch_directory(&self, _plugin_id: &str, _watch_id: &str) -> Result<bool, IpcError> {
        Err(IpcError::SystemFsUnavailable)
    }

    /// Starts a non-recursive OS directory watcher forwarding events into `CoreApi`'s event stream.
    ///
    /// # Errors
    ///
    /// Returns [`IpcError`] when `raw_path` is invalid, missing, not a directory, at capacity, or OS watch fails.
    #[cfg(not(target_os = "android"))]
    pub fn watch_directory(
        &self,
        plugin_id: &str,
        raw_path: &str,
        core: Arc<Mutex<CoreApi>>,
    ) -> Result<String, IpcError> {
        let directory = validate_system_path(raw_path)?;
        if !directory.is_dir() {
            return Err(IpcError::SystemFsNotFound);
        }
        let sequence = self.watch_counter.fetch_add(1, Ordering::Relaxed);
        let watch_id = format!("sysfs-watch-{sequence}");
        let emit_watch_id = watch_id.clone();
        let fallback_path = directory.to_string_lossy().into_owned();

        let mut watcher =
            notify::recommended_watcher(move |event_result: notify::Result<Event>| {
                if let Ok(event) = event_result {
                    emit_notify_event(&core, &emit_watch_id, &fallback_path, &event);
                }
            })
            .map_err(|_| IpcError::SystemFsOperationFailed)?;
        watcher
            .watch(&directory, RecursiveMode::NonRecursive)
            .map_err(|_| IpcError::SystemFsOperationFailed)?;

        let mut watch_registry = self
            .watches
            .lock()
            .map_err(|_| IpcError::StateUnavailable)?;
        if watch_registry.len() >= MAX_ACTIVE_WATCHES {
            return Err(IpcError::SystemFsOperationFailed);
        }
        watch_registry.insert(
            watch_id.clone(),
            ActiveWatch {
                plugin_id: plugin_id.to_owned(),
                _watcher: watcher,
            },
        );
        Ok(watch_id)
    }

    /// Mobile stub rejecting OS directory watching on Android.
    ///
    /// # Errors
    ///
    /// Always returns [`IpcError::SystemFsUnavailable`].
    #[cfg(target_os = "android")]
    pub fn watch_directory(
        &self,
        _plugin_id: &str,
        _raw_path: &str,
        _core: Arc<Mutex<CoreApi>>,
    ) -> Result<String, IpcError> {
        Err(IpcError::SystemFsUnavailable)
    }

    /// Removes a finished job identifier from the active cancellation map.
    fn unregister_job(&self, job_id: &str) {
        if let Ok(mut jobs) = self.jobs.lock() {
            jobs.remove(job_id);
        }
    }
}

impl Default for SystemFsRuntime {
    fn default() -> Self {
        Self::new()
    }
}

/// Computes capability flags reflecting both the active OS platform and approved plugin permissions.
#[must_use]
pub fn build_capabilities(approved: &BTreeSet<PluginPermission>) -> SystemFsCapabilitiesDto {
    let is_linux = cfg!(target_os = "linux");
    let is_windows = cfg!(target_os = "windows");
    let is_desktop = is_linux || is_windows;
    let can_read = is_desktop && approved.contains(&PluginPermission::SystemFsRead);
    let can_write = is_desktop && approved.contains(&PluginPermission::SystemFsWrite);
    let can_trash = is_desktop && approved.contains(&PluginPermission::SystemFsTrash);
    let can_launch = is_desktop && approved.contains(&PluginPermission::OsLaunch);

    let platform = if is_windows {
        "windows"
    } else if is_linux {
        "linux"
    } else {
        "android"
    };
    let path_separator = if is_windows { "\\" } else { "/" };

    SystemFsCapabilitiesDto {
        can_chmod: is_linux && can_write,
        can_compress: can_write,
        can_open_terminal: can_launch,
        can_open_with: can_launch,
        can_read,
        can_recents: can_read,
        can_trash,
        can_watch: can_read,
        can_write,
        path_separator: path_separator.to_owned(),
        platform: platform.to_owned(),
    }
}

/// Builds a normalized [`SystemFsEntryDto`] from `fs::symlink_metadata` without following symlinks.
///
/// # Errors
///
/// Returns [`IpcError::SystemFsNotFound`] or [`IpcError::SystemFsOperationFailed`] when `lstat` fails.
pub(super) fn build_system_fs_entry(
    path: &Path,
    count_children: bool,
) -> Result<SystemFsEntryDto, IpcError> {
    let metadata = fs::symlink_metadata(path).map_sysfs_io()?;
    let file_type = metadata.file_type();
    let is_symlink = file_type.is_symlink();
    let is_dir = !is_symlink && file_type.is_dir();
    let name = extract_entry_name(path);
    let extension = if is_dir {
        String::new()
    } else {
        extract_lowercase_extension(&name)
    };
    let symlink_target = if is_symlink {
        fs::read_link(path)
            .ok()
            .map(|target| target.to_string_lossy().into_owned())
    } else {
        None
    };
    let child_count = if is_dir && count_children {
        count_directory_children_bounded(path)
    } else {
        None
    };
    let mime_type = if is_dir || is_symlink {
        String::new()
    } else {
        mime_type_for_path(&name).to_owned()
    };

    #[cfg(unix)]
    let permissions_text = Some(format_unix_permissions_text(&metadata));
    #[cfg(not(unix))]
    let permissions_text = None;

    Ok(SystemFsEntryDto {
        child_count,
        created_at_ms: metadata.created().ok().and_then(system_time_to_unix_ms),
        extension,
        is_dir,
        is_executable: is_entry_executable(&metadata, is_dir || is_symlink),
        is_hidden: is_entry_hidden(&name, &metadata),
        is_readonly: metadata.permissions().readonly(),
        is_symlink,
        mime_type,
        modified_at_ms: metadata.modified().ok().and_then(system_time_to_unix_ms),
        name,
        path: path.to_string_lossy().into_owned(),
        permissions_text,
        size_bytes: if is_dir { 0 } else { metadata.len() },
        symlink_target,
    })
}

/// Allocates a non-colliding sibling copy name (`name (copy).ext`, `name (copy 2).ext`, ...) inside `target_dir`.
#[must_use]
pub(super) fn build_unique_collision_path(target_dir: &Path, file_name: &str) -> PathBuf {
    let (stem, extension_with_dot) = split_file_name_stem_extension(file_name);
    let first_candidate = target_dir.join(format!("{stem} (copy){extension_with_dot}"));
    if !path_exists_no_follow(&first_candidate) {
        return first_candidate;
    }
    for index in 2_u32..10_000_u32 {
        let candidate = target_dir.join(format!("{stem} (copy {index}){extension_with_dot}"));
        if !path_exists_no_follow(&candidate) {
            return candidate;
        }
    }
    target_dir.join(format!("{stem} (copy overflow){extension_with_dot}"))
}

/// Returns [`IpcError::SystemFsJobCancelled`] when `cancel_flag` has been raised.
///
/// # Errors
///
/// Returns [`IpcError::SystemFsJobCancelled`] if cancelled.
pub(super) fn check_not_cancelled(cancel_flag: &AtomicBool) -> Result<(), IpcError> {
    if cancel_flag.load(Ordering::SeqCst) {
        Err(IpcError::SystemFsJobCancelled)
    } else {
        Ok(())
    }
}

/// Returns true when `path` represents a filesystem root (for example `/` or `C:\`).
#[must_use]
pub(super) fn is_filesystem_root(path: &Path) -> bool {
    path.parent().is_none()
}

/// Extension trait mapping `std::io::Result<T>` into sanitized desktop System-FS [`IpcError`] values.
pub(super) trait MapSystemFsIo<T> {
    /// Maps an I/O error into [`IpcError::SystemFsNotFound`], [`IpcError::SystemFsConflict`], or [`IpcError::SystemFsOperationFailed`].
    ///
    /// # Errors
    ///
    /// Returns [`IpcError`] when the underlying I/O call returned `Err`.
    fn map_sysfs_io(self) -> Result<T, IpcError>;
}

impl<T> MapSystemFsIo<T> for std::io::Result<T> {
    fn map_sysfs_io(self) -> Result<T, IpcError> {
        self.map_err(|error| map_io_error(&error))
    }
}

/// Maps a standard I/O error reference into a sanitized [`IpcError`] variant.
#[must_use]
pub(super) fn map_io_error(error: &std::io::Error) -> IpcError {
    match error.kind() {
        std::io::ErrorKind::NotFound => IpcError::SystemFsNotFound,
        std::io::ErrorKind::AlreadyExists => IpcError::SystemFsConflict,
        _ => IpcError::SystemFsOperationFailed,
    }
}

/// Returns true when `path` exists on disk (including broken symlinks) without following symlinks.
#[must_use]
pub(super) fn path_exists_no_follow(path: &Path) -> bool {
    fs::symlink_metadata(path).is_ok()
}

/// Validates a non-empty single file or folder name rejecting separators, traversal, and control chars.
///
/// # Errors
///
/// Returns [`IpcError::SystemFsInvalidPath`] when `raw` fails safety checks.
pub(super) fn validate_single_segment(raw: &str) -> Result<&str, IpcError> {
    if raw.is_empty()
        || raw.len() > MAX_FILENAME_BYTES
        || raw == "."
        || raw == ".."
        || raw.contains('\0')
        || raw.contains('/')
        || raw.contains('\\')
        || raw.chars().any(is_forbidden_control_or_bidi)
    {
        return Err(IpcError::SystemFsInvalidPath);
    }
    Ok(raw)
}

/// Validates an absolute OS filesystem path rejecting NUL bytes, BiDi/control chars, and `..` traversal.
///
/// # Errors
///
/// Returns [`IpcError::SystemFsInvalidPath`] when `raw` is empty, relative, oversized, or unsafe.
pub(super) fn validate_system_path(raw: &str) -> Result<PathBuf, IpcError> {
    if raw.is_empty()
        || raw.len() > MAX_SYSTEM_PATH_BYTES
        || raw.contains('\0')
        || raw.chars().any(is_forbidden_control_or_bidi)
    {
        return Err(IpcError::SystemFsInvalidPath);
    }
    let path = Path::new(raw);
    if !path.is_absolute() {
        return Err(IpcError::SystemFsInvalidPath);
    }
    for component in path.components() {
        if matches!(component, Component::ParentDir) {
            return Err(IpcError::SystemFsInvalidPath);
        }
    }
    Ok(path.to_path_buf())
}

/// Validates an optional caller-supplied job identifier.
///
/// # Errors
///
/// Returns [`IpcError::SystemFsInvalidPath`] when `raw` exceeds bounds or contains control characters.
fn validate_job_id(raw: Option<&str>) -> Result<Option<String>, IpcError> {
    let Some(value) = raw else {
        return Ok(None);
    };
    let trimmed = value.trim();
    if trimmed.is_empty() {
        return Ok(None);
    }
    if trimmed.len() > MAX_JOB_ID_BYTES
        || trimmed.contains('\0')
        || trimmed.chars().any(is_forbidden_control_or_bidi)
    {
        return Err(IpcError::SystemFsInvalidPath);
    }
    Ok(Some(trimmed.to_owned()))
}

/// Counts immediate children of `directory`, bounded by [`MAX_CHILD_COUNT_SCAN`].
fn count_directory_children_bounded(directory: &Path) -> Option<u64> {
    let entries = fs::read_dir(directory).ok()?;
    let mut count = 0_u64;
    for entry_result in entries {
        if entry_result.is_ok() {
            count = count.saturating_add(1);
            if count >= MAX_CHILD_COUNT_SCAN {
                break;
            }
        }
    }
    Some(count)
}

/// Forwards a `notify` filesystem event into `CoreApi`'s reactive event stream.
#[cfg(not(target_os = "android"))]
fn emit_notify_event(
    core: &Arc<Mutex<CoreApi>>,
    watch_id: &str,
    fallback_path: &str,
    event: &Event,
) {
    let Some(change_kind) = map_notify_event_kind(event.kind) else {
        return;
    };
    let target_path = event.paths.first().map_or_else(
        || fallback_path.to_owned(),
        |path| path.to_string_lossy().into_owned(),
    );
    if let Ok(mut guard) = core.lock() {
        guard.emit_system_fs_changed(watch_id.to_owned(), target_path, change_kind.to_owned());
    }
}

/// Extracts the display name of an entry path, falling back to the full path string for roots.
fn extract_entry_name(path: &Path) -> String {
    path.file_name().map_or_else(
        || path.to_string_lossy().into_owned(),
        |segment| segment.to_string_lossy().into_owned(),
    )
}

/// Extracts a lowercase file extension without leading dot (empty string for dotfiles or no dot).
fn extract_lowercase_extension(file_name: &str) -> String {
    let (_, extension_with_dot) = split_file_name_stem_extension(file_name);
    extension_with_dot
        .trim_start_matches('.')
        .to_ascii_lowercase()
}

/// Formats Unix rwx permission triplets (`rwxr-xr-x`).
#[cfg(unix)]
fn format_unix_permissions_text(metadata: &fs::Metadata) -> String {
    use std::os::unix::fs::PermissionsExt;

    let mode = metadata.permissions().mode();
    let bits = [
        (0o400, 'r'),
        (0o200, 'w'),
        (0o100, 'x'),
        (0o040, 'r'),
        (0o020, 'w'),
        (0o010, 'x'),
        (0o004, 'r'),
        (0o002, 'w'),
        (0o001, 'x'),
    ];
    let mut text = String::with_capacity(9);
    for (mask, glyph) in bits {
        text.push(if (mode & mask) != 0 { glyph } else { '-' });
    }
    text
}

/// Returns true when a regular file has any POSIX execute bit set.
#[cfg(unix)]
fn is_entry_executable(metadata: &fs::Metadata, is_dir_or_symlink: bool) -> bool {
    use std::os::unix::fs::PermissionsExt;

    !is_dir_or_symlink && (metadata.permissions().mode() & 0o111) != 0
}

/// Returns false for POSIX executable bit checks on non-Unix targets.
#[cfg(not(unix))]
const fn is_entry_executable(_metadata: &fs::Metadata, _is_dir_or_symlink: bool) -> bool {
    false
}

/// Returns true when an entry is hidden according to platform conventions.
#[cfg(windows)]
fn is_entry_hidden(name: &str, metadata: &fs::Metadata) -> bool {
    use std::os::windows::fs::MetadataExt;

    const FILE_ATTRIBUTE_HIDDEN: u32 = 0x2;
    name.starts_with('.') || (metadata.file_attributes() & FILE_ATTRIBUTE_HIDDEN) != 0
}

/// Returns true when an entry name starts with a dot on Unix platforms.
#[cfg(not(windows))]
fn is_entry_hidden(name: &str, _metadata: &fs::Metadata) -> bool {
    name.starts_with('.')
}

/// Translates `notify::EventKind` into canonical `core:fs:changed` change-kind tokens.
#[cfg(not(target_os = "android"))]
const fn map_notify_event_kind(kind: EventKind) -> Option<&'static str> {
    match kind {
        EventKind::Create(_) => Some("created"),
        EventKind::Modify(_) => Some("modified"),
        EventKind::Remove(_) => Some("deleted"),
        EventKind::Any | EventKind::Other => Some("changed"),
        EventKind::Access(_) => None,
    }
}
