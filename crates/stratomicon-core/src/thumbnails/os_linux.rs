// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Linux freedesktop.org `.thumbnailer` descriptor discovery, shell-free `Exec=` command
//! execution with strict timeouts, and verified read-only `$XDG_CACHE_HOME/thumbnails/` lookups.

use std::collections::{BTreeMap, BTreeSet};
use std::env;
use std::ffi::OsStr;
use std::fs;
use std::io::Read;
#[cfg(target_os = "linux")]
use std::os::unix::ffi::OsStrExt;
#[cfg(unix)]
use std::os::unix::fs::PermissionsExt;
#[cfg(unix)]
use std::os::unix::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::{mpsc, Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

use stratomicon_library::{
    encode_posix_file_uri_bytes, is_forbidden_control_or_bidi, is_video_container_mime,
    md5_hex_lower, read_png_freedesktop_metadata, sanitize_single_line_label, ThumbnailBucket,
};

use crate::error::CoreError;
use crate::fs_util::{is_symlink_or_reparse_point, read_regular_file_bounded_bytes};

use super::os_backend::OsThumbnailBackend;
use super::types::{
    OsThumbnailOutcome, OsThumbnailRequest, THUMBNAIL_JOB_TIMEOUT_SECS,
    VIDEO_THUMBNAIL_JOB_TIMEOUT_SECS,
};

/// Maximum bytes read from a single freedesktop `.thumbnailer` descriptor (`256 KiB`).
const MAX_THUMBNAILER_FILE_BYTES: usize = 256 * 1024;

/// Maximum `.thumbnailer` descriptors loaded across XDG data directories.
const MAX_THUMBNAILER_ENTRIES: usize = 256;

/// Maximum sanitized detail characters surfaced from a failed OS thumbnailer subprocess (`512 B`).
const MAX_SUBPROCESS_ERROR_BYTES: usize = 512;

/// Maximum raw stderr bytes retained from a failing OS thumbnailer subprocess (`512 B`).
const MAX_SUBPROCESS_STDERR_CAPTURE_BYTES: usize = 512;

/// Duration for which the parsed `.thumbnailer` catalog stays cached before rescanning XDG dirs.
const CATALOG_CACHE_TTL: Duration = Duration::from_secs(30);

/// Polling interval while waiting for a Linux thumbnailer child process within its timeout budget.
const CHILD_WAIT_POLL_INTERVAL: Duration = Duration::from_millis(15);

/// Maximum wait after child exit for the bounded stderr reader thread to finish draining.
const STDERR_DRAIN_TIMEOUT: Duration = Duration::from_millis(250);

/// Parsed freedesktop.org `[Thumbnailer Entry]` descriptor.
#[derive(Clone, Debug, Eq, PartialEq)]
pub(crate) struct LinuxThumbnailerEntry {
    /// Raw `Exec=` template containing `%i`/`%u`/`%o`/`%s` field codes.
    pub(crate) exec_template: String,
    /// Stem identifier of the `.thumbnailer` file (for example `glycin-image-rs`).
    pub(crate) id: String,
    /// Lowercase MIME essences handled by this thumbnailer.
    pub(crate) mime_types: Vec<String>,
    /// Optional `TryExec=` program name or absolute path that must exist before using this entry.
    pub(crate) try_exec: Option<String>,
}

/// Cached snapshot of discovered Linux `.thumbnailer` entries indexed by lowercase MIME essence.
#[derive(Clone, Debug)]
struct CachedThumbnailerCatalog {
    by_mime: BTreeMap<String, Vec<LinuxThumbnailerEntry>>,
    entry_count: usize,
    loaded_at: Instant,
}

/// Tokenizer state for freedesktop `Exec=` lines without shell interpolation.
struct ExecTokenizerState {
    active_quote: Option<char>,
    current: String,
    escaped: bool,
    token_started: bool,
    tokens: Vec<String>,
}

/// Shared freedesktop cache lookup configuration for [`LinuxOsThumbnailBackend`].
#[derive(Clone, Debug)]
enum SharedCacheConfig {
    /// Resolve `$XDG_CACHE_HOME/thumbnails` or `$HOME/.cache/thumbnails` from the environment.
    DefaultXdg,
    /// Disable shared freedesktop cache reads (used in isolated tests).
    Disabled,
    /// Read from one explicit cache root directory.
    Explicit(PathBuf),
}

/// Linux OS thumbnail backend docking onto freedesktop.org `.thumbnailer` entries and verified
/// read-only `$XDG_CACHE_HOME/thumbnails/` lookups.
pub struct LinuxOsThumbnailBackend {
    catalog: Mutex<Option<Arc<CachedThumbnailerCatalog>>>,
    explicit_thumbnailer_dirs: Option<Vec<PathBuf>>,
    shared_cache: SharedCacheConfig,
    timeout: Duration,
}

impl LinuxOsThumbnailBackend {
    /// Creates a Linux OS thumbnail backend using standard XDG `.thumbnailer` and cache directories.
    #[must_use]
    pub const fn new() -> Self {
        Self {
            catalog: Mutex::new(None),
            explicit_thumbnailer_dirs: None,
            shared_cache: SharedCacheConfig::DefaultXdg,
            timeout: Duration::from_secs(THUMBNAIL_JOB_TIMEOUT_SECS),
        }
    }

    /// Creates a backend bound to explicit `.thumbnailer` directories and timeout (for deterministic tests).
    #[must_use]
    pub fn with_directories_for_test(
        thumbnailer_dirs: Vec<PathBuf>,
        shared_cache_root: Option<PathBuf>,
        timeout: Duration,
    ) -> Self {
        Self {
            catalog: Mutex::new(None),
            explicit_thumbnailer_dirs: Some(thumbnailer_dirs),
            shared_cache: match shared_cache_root {
                Some(path) => SharedCacheConfig::Explicit(path),
                None => SharedCacheConfig::Disabled,
            },
            timeout,
        }
    }

    /// Returns a shared cached catalog snapshot via `Arc::clone`, rescanning XDG directories when stale.
    fn load_catalog(&self) -> Result<Arc<CachedThumbnailerCatalog>, CoreError> {
        let mut guard = self
            .catalog
            .lock()
            .map_err(|_| CoreError::ThumbnailOsBackendFailed {
                detail: "thumbnailer catalog lock poisoned".into(),
            })?;
        if let Some(existing) = guard.as_ref() {
            if existing.loaded_at.elapsed() < CATALOG_CACHE_TTL {
                return Ok(Arc::clone(existing));
            }
        }
        let dirs = self
            .explicit_thumbnailer_dirs
            .clone()
            .unwrap_or_else(collect_linux_thumbnailer_directories);
        let refreshed = Arc::new(scan_thumbnailer_directories(&dirs));
        *guard = Some(Arc::clone(&refreshed));
        Ok(refreshed)
    }

    /// Resolves the freedesktop shared thumbnail cache root (`$XDG_CACHE_HOME/thumbnails` or `~/.cache/thumbnails`).
    fn shared_cache_root(&self) -> Option<PathBuf> {
        match &self.shared_cache {
            SharedCacheConfig::DefaultXdg => resolve_freedesktop_thumbnail_cache_dir(
                env::var_os("XDG_CACHE_HOME").map(PathBuf::from).as_deref(),
                unix_home_dir().as_deref(),
            ),
            SharedCacheConfig::Disabled => None,
            SharedCacheConfig::Explicit(path) => Some(path.clone()),
        }
    }
}

impl Default for LinuxOsThumbnailBackend {
    fn default() -> Self {
        Self::new()
    }
}

impl OsThumbnailBackend for LinuxOsThumbnailBackend {
    fn backend_name(&self) -> &'static str {
        "os:linux:freedesktop"
    }

    fn generate_thumbnail(
        &self,
        request: &OsThumbnailRequest,
    ) -> Result<OsThumbnailOutcome, CoreError> {
        let mut cached_file_uri: Option<String> = None;
        if let Some(shared_root) = self.shared_cache_root() {
            let file_uri = encode_path_to_file_uri(&request.canonical_path)?;
            if let Some(bytes) = try_read_verified_freedesktop_cache(
                &shared_root,
                &file_uri,
                request.bucket,
                request.mtime_secs,
                request.size_bytes,
            ) {
                if let Ok(meta) = fs::symlink_metadata(&request.output_path) {
                    if is_symlink_or_reparse_point(&meta) || !meta.file_type().is_file() {
                        return Err(CoreError::ThumbnailInvalidOutput);
                    }
                }
                fs::write(&request.output_path, &bytes).map_err(|error| {
                    CoreError::ThumbnailOsBackendFailed {
                        detail: sanitize_single_line_label(
                            &format!("failed to stage shared freedesktop thumbnail: {error}"),
                            MAX_SUBPROCESS_ERROR_BYTES,
                        ),
                    }
                })?;
                return Ok(OsThumbnailOutcome::Generated {
                    provider_id: "os:linux:xdg-cache".to_owned(),
                    source_height: None,
                    source_width: None,
                });
            }
            cached_file_uri = Some(file_uri);
        }

        let catalog = self.load_catalog()?;
        if catalog.entry_count == 0 {
            return Err(CoreError::ThumbnailOsBackendUnavailable {
                detail:
                    "no freedesktop .thumbnailer descriptors are installed in XDG data directories"
                        .into(),
            });
        }

        let normalized_mime = request.mime_type.trim().to_ascii_lowercase();
        let path_env = env::var_os("PATH");
        let candidates =
            select_thumbnailer_candidates(&catalog.by_mime, &normalized_mime, path_env.as_deref())?;
        if candidates.is_empty() {
            return Ok(OsThumbnailOutcome::Unsupported);
        }

        let file_uri = match cached_file_uri {
            Some(uri) => uri,
            None => encode_path_to_file_uri(&request.canonical_path)?,
        };

        let effective_timeout = if self.explicit_thumbnailer_dirs.is_none()
            && is_video_container_mime(&normalized_mime)
        {
            Duration::from_secs(VIDEO_THUMBNAIL_JOB_TIMEOUT_SECS)
        } else {
            self.timeout
        };

        let mut last_error: Option<CoreError> = None;
        for candidate in candidates {
            let _ = fs::remove_file(&request.output_path);
            let (program, arguments) = match expand_thumbnailer_command(
                &candidate.exec_template,
                &request.canonical_path,
                &file_uri,
                &request.output_path,
                request.bucket.max_edge_px(),
            ) {
                Ok(command) => command,
                Err(error) => {
                    last_error = Some(error);
                    continue;
                }
            };
            match run_thumbnailer_command(&program, &arguments, effective_timeout, &candidate.id) {
                Ok(()) if is_regular_non_symlink_file(&request.output_path) => {
                    return Ok(OsThumbnailOutcome::Generated {
                        provider_id: format!("os:linux:{}", candidate.id),
                        source_height: None,
                        source_width: None,
                    });
                }
                Ok(()) => {
                    let _ = fs::remove_file(&request.output_path);
                    last_error = Some(CoreError::ThumbnailInvalidOutput);
                }
                Err(error) => {
                    let _ = fs::remove_file(&request.output_path);
                    last_error = Some(error);
                }
            }
        }

        Err(last_error.unwrap_or(CoreError::ThumbnailInvalidOutput))
    }

    fn shutdown(&self) {
        if let Ok(mut guard) = self.catalog.lock() {
            *guard = None;
        }
    }
}

/// Expands a freedesktop `.thumbnailer` `Exec=` template into `(program, arguments)` with `%i`,
/// `%u`, `%o`, `%s`, and literal `%%` unescaping, never invoking a shell.
///
/// # Errors
///
/// Returns [`CoreError::ThumbnailOsBackendFailed`] if the template has no program or omits `%o`.
pub(crate) fn expand_thumbnailer_command(
    exec_template: &str,
    input_path: &Path,
    input_uri: &str,
    output_path: &Path,
    size_px: u32,
) -> Result<(String, Vec<String>), CoreError> {
    let tokens = tokenize_thumbnailer_exec(exec_template);
    let Some((program, raw_arguments)) = tokens.split_first() else {
        return Err(CoreError::ThumbnailOsBackendFailed {
            detail: "thumbnailer Exec line is empty".into(),
        });
    };
    if program.is_empty() || program.chars().any(is_forbidden_control_or_bidi) {
        return Err(CoreError::ThumbnailOsBackendFailed {
            detail: "thumbnailer program name is invalid".into(),
        });
    }

    let input_text = input_path.to_string_lossy();
    let output_text = output_path.to_string_lossy();
    let size_text = size_px.to_string();
    let mut expanded = Vec::with_capacity(raw_arguments.len());
    let mut saw_output = false;

    for token in raw_arguments {
        let mut built = String::with_capacity(token.len());
        let mut chars = token.chars();
        while let Some(character) = chars.next() {
            if character != '%' {
                built.push(character);
                continue;
            }
            match chars.next() {
                Some('i') => built.push_str(input_text.as_ref()),
                Some('u') => built.push_str(input_uri),
                Some('o') => {
                    built.push_str(output_text.as_ref());
                    saw_output = true;
                }
                Some('s') => built.push_str(&size_text),
                Some('%') | None => built.push('%'),
                Some(other) => {
                    built.push('%');
                    built.push(other);
                }
            }
        }
        expanded.push(built);
    }

    if !saw_output {
        return Err(CoreError::ThumbnailOsBackendFailed {
            detail: "thumbnailer Exec line does not specify %o output path".into(),
        });
    }
    Ok((program.clone(), expanded))
}

/// Parses one freedesktop.org `.thumbnailer` INI file (`[Thumbnailer Entry]`).
#[must_use]
pub(crate) fn parse_thumbnailer_descriptor(
    entry_id: &str,
    content: &str,
) -> Option<LinuxThumbnailerEntry> {
    let mut in_entry_section = false;
    let mut exec_template: Option<String> = None;
    let mut try_exec: Option<String> = None;
    let mut mime_types: Vec<String> = Vec::new();

    for raw_line in content.lines() {
        let line = raw_line.trim();
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        if line.starts_with('[') && line.ends_with(']') {
            in_entry_section = line == "[Thumbnailer Entry]";
            continue;
        }
        if !in_entry_section {
            continue;
        }
        let Some((key, value)) = line.split_once('=') else {
            continue;
        };
        let trimmed_value = value.trim();
        match key.trim() {
            "Exec" if exec_template.is_none() && !trimmed_value.is_empty() => {
                exec_template = Some(trimmed_value.to_owned());
            }
            "TryExec" if try_exec.is_none() && !trimmed_value.is_empty() => {
                try_exec = Some(trimmed_value.to_owned());
            }
            "MimeType" => {
                for raw_mime in trimmed_value.split(';') {
                    let candidate = raw_mime.trim().to_ascii_lowercase();
                    if candidate.contains('/') && !candidate.is_empty() {
                        mime_types.push(candidate);
                    }
                }
            }
            _ => {}
        }
    }

    let resolved_exec = exec_template?;
    if mime_types.is_empty() {
        return None;
    }
    Some(LinuxThumbnailerEntry {
        exec_template: resolved_exec,
        id: entry_id.to_owned(),
        mime_types,
        try_exec,
    })
}

/// Resolves ordered XDG `thumbnailers/` directories ignoring empty or relative environment paths.
#[must_use]
pub(crate) fn resolve_linux_thumbnailer_directories(
    xdg_data_home: Option<&Path>,
    home: Option<&Path>,
    xdg_data_dirs: Option<&OsStr>,
) -> Vec<PathBuf> {
    let mut directories = Vec::new();
    if let Some(data_home) = xdg_data_home.filter(|path| is_posix_absolute_path(path)) {
        directories.push(data_home.join("thumbnailers"));
    } else if let Some(home_dir) = home.filter(|path| is_posix_absolute_path(path)) {
        directories.push(home_dir.join(".local").join("share").join("thumbnailers"));
    }

    let mut added_system_dir = false;
    if let Some(raw_data_dirs) = xdg_data_dirs {
        for candidate in split_posix_path_list(raw_data_dirs) {
            if is_posix_absolute_path(&candidate) {
                directories.push(candidate.join("thumbnailers"));
                added_system_dir = true;
            }
        }
    }
    if !added_system_dir {
        directories.push(PathBuf::from("/usr/local/share/thumbnailers"));
        directories.push(PathBuf::from("/usr/share/thumbnailers"));
    }
    directories
}

/// Resolves `$XDG_CACHE_HOME/thumbnails` or `$HOME/.cache/thumbnails` ignoring relative paths.
#[must_use]
pub(crate) fn resolve_freedesktop_thumbnail_cache_dir(
    xdg_cache_home: Option<&Path>,
    home: Option<&Path>,
) -> Option<PathBuf> {
    if let Some(cache_home) = xdg_cache_home.filter(|path| is_posix_absolute_path(path)) {
        return Some(cache_home.join("thumbnails"));
    }
    home.filter(|path| is_posix_absolute_path(path))
        .map(|home_dir| home_dir.join(".cache").join("thumbnails"))
}

/// Tokenizes a freedesktop `Exec=` line respecting quotes and backslash escapes.
#[must_use]
pub(crate) fn tokenize_thumbnailer_exec(exec_line: &str) -> Vec<String> {
    let mut state = ExecTokenizerState {
        active_quote: None,
        current: String::new(),
        escaped: false,
        token_started: false,
        tokens: Vec::new(),
    };
    for character in exec_line.chars() {
        step_exec_tokenizer(&mut state, character);
    }
    if state.token_started {
        state.tokens.push(state.current);
    }
    state.tokens
}

/// Reads `$XDG_CACHE_HOME/thumbnails/<dir>/<md5(uri)>.png` when non-symlinked and its `Thumb::MTime`
/// and optional `Thumb::Size` metadata strictly match the target file.
#[must_use]
pub(crate) fn try_read_verified_freedesktop_cache(
    shared_cache_root: &Path,
    file_uri: &str,
    bucket: ThumbnailBucket,
    expected_mtime_secs: u64,
    expected_size_bytes: u64,
) -> Option<Vec<u8>> {
    if expected_mtime_secs == 0 {
        return None;
    }
    let digest = md5_hex_lower(file_uri.as_bytes());
    let bucket_dir = shared_cache_root.join(bucket.freedesktop_dir_name());
    let root_symlink = fs::symlink_metadata(shared_cache_root)
        .map_or(true, |meta| is_symlink_or_reparse_point(&meta));
    let bucket_symlink =
        fs::symlink_metadata(&bucket_dir).map_or(true, |meta| is_symlink_or_reparse_point(&meta));
    if root_symlink || bucket_symlink {
        return None;
    }
    let candidate_path = bucket_dir.join(format!("{digest}.png"));
    let bytes =
        read_regular_file_bounded_bytes(&candidate_path, bucket.max_output_bytes(), |_, _| {
            CoreError::ThumbnailInvalidOutput
        })
        .ok()?;
    let meta = read_png_freedesktop_metadata(&bytes).ok()?;
    if meta.mtime_secs != Some(expected_mtime_secs) {
        return None;
    }
    if let Some(meta_size) = meta.size_bytes {
        if meta_size != expected_size_bytes {
            return None;
        }
    }
    if let Some(meta_uri) = meta.uri.as_deref() {
        if meta_uri != file_uri {
            return None;
        }
    }
    Some(bytes)
}

/// Collects ordered XDG `thumbnailers/` search directories from the live environment.
fn collect_linux_thumbnailer_directories() -> Vec<PathBuf> {
    let data_home = env::var_os("XDG_DATA_HOME").map(PathBuf::from);
    let home = unix_home_dir();
    let data_dirs = env::var_os("XDG_DATA_DIRS");
    resolve_linux_thumbnailer_directories(
        data_home.as_deref(),
        home.as_deref(),
        data_dirs.as_deref(),
    )
}

/// Reads POSIX `$HOME` on Unix targets for XDG base directory defaults.
#[cfg(unix)]
fn unix_home_dir() -> Option<PathBuf> {
    env::var_os("HOME").map(PathBuf::from)
}

/// Returns `None` on non-Unix targets where XDG `$HOME` lookup does not apply.
#[cfg(not(unix))]
fn unix_home_dir() -> Option<PathBuf> {
    None
}

/// Encodes an absolute canonical path as an RFC 8089 `file://` URI.
fn encode_path_to_file_uri(canonical_path: &Path) -> Result<String, CoreError> {
    #[cfg(target_os = "linux")]
    let raw_bytes = canonical_path.as_os_str().as_bytes();
    #[cfg(not(target_os = "linux"))]
    let path_utf8 = canonical_path.to_string_lossy();
    #[cfg(not(target_os = "linux"))]
    let raw_bytes = path_utf8.as_bytes();

    encode_posix_file_uri_bytes(raw_bytes).ok_or_else(|| CoreError::ThumbnailOsBackendFailed {
        detail: "canonical file path could not be encoded as a POSIX file:// URI".into(),
    })
}

/// Returns true when `program` resolves to an existing executable regular file directly or via `PATH`.
fn executable_exists(program: &str, path_env: Option<&OsStr>) -> bool {
    if program.is_empty() || program.chars().any(is_forbidden_control_or_bidi) {
        return false;
    }
    let direct = Path::new(program);
    if direct.components().count() > 1 || direct.is_absolute() {
        return is_executable_regular_file(direct);
    }
    let Some(paths) = path_env else {
        return false;
    };
    env::split_paths(paths).any(|directory| is_executable_regular_file(&directory.join(program)))
}

/// Returns true when `path` is a regular file with execute permissions (`mode & 0o111 != 0` on Unix).
fn is_executable_regular_file(path: &Path) -> bool {
    let Ok(metadata) = fs::metadata(path) else {
        return false;
    };
    #[cfg(unix)]
    {
        metadata.is_file() && (metadata.permissions().mode() & 0o111) != 0
    }
    #[cfg(not(unix))]
    {
        metadata.is_file()
    }
}

/// Returns true when `path` is an absolute POSIX path (`/`-rooted per freedesktop XDG rules),
/// evaluating identically across Unix and non-Unix hosts.
fn is_posix_absolute_path(path: &Path) -> bool {
    #[cfg(unix)]
    {
        path.is_absolute()
    }
    #[cfg(not(unix))]
    {
        path.to_str().is_some_and(|text| text.starts_with('/'))
    }
}

/// Returns freedesktop `.thumbnailer` fallback MIME aliases for canonical primary MIME types.
const fn mime_type_freedesktop_aliases(normalized_mime: &str) -> &'static [&'static str] {
    match normalized_mime.as_bytes() {
        b"application/postscript" => &["image/x-eps"],
        b"application/vnd.rn-realmedia" => &["video/vnd.rn-realvideo"],
        b"audio/opus" => &["audio/x-opus+ogg"],
        b"audio/wav" => &["audio/x-wav", "audio/vnd.wave"],
        b"image/heic" => &["image/heif"],
        b"image/heif" => &["image/heic"],
        b"image/x-eps" => &["application/postscript"],
        b"image/x-icon" => &["image/vnd.microsoft.icon"],
        b"video/3gp" => &["video/3gpp"],
        b"video/3gpp" => &["video/3gp"],
        b"video/matroska" => &["video/x-matroska"],
        b"video/vnd.avi" => &["video/x-msvideo"],
        b"video/vnd.rn-realvideo" => &["application/vnd.rn-realmedia"],
        b"video/x-m4v" => &["video/mp4"],
        b"video/x-matroska" => &["video/matroska"],
        b"video/x-ms-asf" => &["video/x-ms-wmv", "application/vnd.ms-asf"],
        b"video/x-ms-wmv" => &["video/x-ms-asf", "application/vnd.ms-asf"],
        b"video/x-msvideo" => &["video/vnd.avi"],
        _ => &[],
    }
}

/// Returns true when `path` exists as a regular non-symlink, non-reparse file.
fn is_regular_non_symlink_file(path: &Path) -> bool {
    fs::symlink_metadata(path)
        .is_ok_and(|meta| !is_symlink_or_reparse_point(&meta) && meta.file_type().is_file())
}

/// Spawns `program` with `arguments` directly (zero shell) in a dedicated Unix process group,
/// draining bounded stderr without deadlocking on inherited pipes and enforcing `timeout` with
/// process-group termination + reap.
fn run_thumbnailer_command(
    program: &str,
    arguments: &[String],
    timeout: Duration,
    entry_id: &str,
) -> Result<(), CoreError> {
    let mut command = Command::new(program);
    command
        .args(arguments)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::piped());
    #[cfg(unix)]
    {
        command.process_group(0);
    }
    let mut child = command
        .spawn()
        .map_err(|error| CoreError::ThumbnailOsBackendFailed {
            detail: sanitize_single_line_label(
                &format!("failed to spawn {entry_id} ({program}): {error}"),
                MAX_SUBPROCESS_ERROR_BYTES,
            ),
        })?;

    let stderr_rx = child.stderr.take().map(|mut stderr_pipe| {
        let (sender, receiver) = mpsc::sync_channel::<Vec<u8>>(1);
        let _ = thread::spawn(move || {
            let mut captured = Vec::new();
            let mut chunk = [0_u8; 512];
            loop {
                match stderr_pipe.read(&mut chunk) {
                    Ok(0) | Err(_) => break,
                    Ok(bytes_read) => {
                        let remaining =
                            MAX_SUBPROCESS_STDERR_CAPTURE_BYTES.saturating_sub(captured.len());
                        if remaining > 0 {
                            captured.extend_from_slice(&chunk[..bytes_read.min(remaining)]);
                        }
                    }
                }
            }
            let _ = sender.try_send(captured);
        });
        receiver
    });

    let deadline = Instant::now() + timeout;
    loop {
        match child.try_wait() {
            Ok(Some(status)) => {
                let stderr_bytes = stderr_rx
                    .and_then(|rx| rx.recv_timeout(STDERR_DRAIN_TIMEOUT).ok())
                    .unwrap_or_default();
                if status.success() {
                    return Ok(());
                }
                let code_label = status
                    .code()
                    .map_or_else(|| "signal".to_owned(), |code| code.to_string());
                let stderr_text = sanitize_single_line_label(
                    &String::from_utf8_lossy(&stderr_bytes),
                    MAX_SUBPROCESS_STDERR_CAPTURE_BYTES,
                );
                let raw_detail = if stderr_text.is_empty() {
                    format!("{entry_id} exited with status {code_label}")
                } else {
                    format!("{entry_id} exited with status {code_label}: {stderr_text}")
                };
                return Err(CoreError::ThumbnailOsBackendFailed {
                    detail: sanitize_single_line_label(&raw_detail, MAX_SUBPROCESS_ERROR_BYTES),
                });
            }
            Ok(None) => {
                if Instant::now() >= deadline {
                    terminate_thumbnailer_process_group(&mut child);
                    drop(stderr_rx);
                    return Err(CoreError::ThumbnailTimeout);
                }
                thread::sleep(CHILD_WAIT_POLL_INTERVAL);
            }
            Err(error) => {
                terminate_thumbnailer_process_group(&mut child);
                drop(stderr_rx);
                return Err(CoreError::ThumbnailOsBackendFailed {
                    detail: sanitize_single_line_label(
                        &format!("failed waiting on {entry_id}: {error}"),
                        MAX_SUBPROCESS_ERROR_BYTES,
                    ),
                });
            }
        }
    }
}

/// Terminates the spawned thumbnailer's entire Unix process group (preventing orphaned grandchildren
/// from retaining pipes or CPU) before killing and reaping `child`.
fn terminate_thumbnailer_process_group(child: &mut Child) {
    #[cfg(unix)]
    {
        let pgid = child.id();
        if pgid > 1 {
            let _ = Command::new("kill")
                .args(["-KILL", "--", &format!("-{pgid}")])
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .status();
        }
    }
    let _ = child.kill();
    let _ = child.wait();
}

/// Scans ordered non-symlink XDG `thumbnailers/` directories into a deterministic MIME-indexed catalog.
fn scan_thumbnailer_directories(directories: &[PathBuf]) -> CachedThumbnailerCatalog {
    let mut by_mime: BTreeMap<String, Vec<LinuxThumbnailerEntry>> = BTreeMap::new();
    let mut entry_count: usize = 0;

    for directory in directories {
        if entry_count >= MAX_THUMBNAILER_ENTRIES {
            break;
        }
        let Ok(dir_meta) = fs::symlink_metadata(directory) else {
            continue;
        };
        if is_symlink_or_reparse_point(&dir_meta) || !dir_meta.file_type().is_dir() {
            continue;
        }
        let Ok(read_dir) = fs::read_dir(directory) else {
            continue;
        };
        let mut paths: Vec<PathBuf> = read_dir
            .filter_map(Result::ok)
            .map(|entry| entry.path())
            .filter(|path| {
                path.extension()
                    .and_then(OsStr::to_str)
                    .is_some_and(|extension| extension.eq_ignore_ascii_case("thumbnailer"))
            })
            .collect();
        paths.sort();

        for descriptor_path in paths {
            if entry_count >= MAX_THUMBNAILER_ENTRIES {
                break;
            }
            let Ok(bytes) = read_regular_file_bounded_bytes(
                &descriptor_path,
                MAX_THUMBNAILER_FILE_BYTES,
                |_, _| CoreError::ThumbnailOsBackendFailed {
                    detail: "thumbnailer descriptor exceeds size limit".into(),
                },
            ) else {
                continue;
            };
            let Ok(content) = String::from_utf8(bytes) else {
                continue;
            };
            let entry_id = descriptor_path
                .file_stem()
                .and_then(OsStr::to_str)
                .unwrap_or("thumbnailer");
            let Some(parsed) = parse_thumbnailer_descriptor(entry_id, &content) else {
                continue;
            };
            entry_count += 1;
            for mime_type in &parsed.mime_types {
                by_mime
                    .entry(mime_type.clone())
                    .or_default()
                    .push(parsed.clone());
            }
        }
    }

    CachedThumbnailerCatalog {
        by_mime,
        entry_count,
        loaded_at: Instant::now(),
    }
}

/// Collects ordered installed `.thumbnailer` candidates matching `normalized_mime`, preferring
/// exact primary MIME matches before freedesktop alias fallbacks so callers can fall back to
/// secondary thumbnailers on non-zero exit.
fn select_thumbnailer_candidates<'a>(
    by_mime: &'a BTreeMap<String, Vec<LinuxThumbnailerEntry>>,
    normalized_mime: &str,
    path_env: Option<&OsStr>,
) -> Result<Vec<&'a LinuxThumbnailerEntry>, CoreError> {
    let mut matched_any = false;
    let mut seen_keys: BTreeSet<(&str, &str)> = BTreeSet::new();
    let mut candidates = Vec::new();
    let alias_mimes = mime_type_freedesktop_aliases(normalized_mime);

    for candidate_mime in std::iter::once(normalized_mime).chain(alias_mimes.iter().copied()) {
        let Some(entries) = by_mime.get(candidate_mime) else {
            continue;
        };
        if entries.is_empty() {
            continue;
        }
        matched_any = true;
        for entry in entries {
            let has_exec = if let Some(try_program) =
                entry.try_exec.as_deref().filter(|value| !value.is_empty())
            {
                executable_exists(try_program, path_env)
            } else {
                tokenize_thumbnailer_exec(&entry.exec_template)
                    .first()
                    .is_some_and(|name| executable_exists(name, path_env))
            };
            if has_exec && seen_keys.insert((entry.id.as_str(), entry.exec_template.as_str())) {
                candidates.push(entry);
            }
        }
    }

    if !matched_any {
        return Ok(Vec::new());
    }
    if candidates.is_empty() {
        return Err(CoreError::ThumbnailOsBackendUnavailable {
            detail: sanitize_single_line_label(
                &format!("configured thumbnailer executable for {normalized_mime} is missing"),
                MAX_SUBPROCESS_ERROR_BYTES,
            ),
        });
    }
    Ok(candidates)
}

/// Splits a colon-delimited XDG `XDG_DATA_DIRS` environment value into candidate paths across all OSes.
fn split_posix_path_list(raw_paths: &OsStr) -> Vec<PathBuf> {
    #[cfg(unix)]
    {
        env::split_paths(raw_paths).collect()
    }
    #[cfg(not(unix))]
    {
        raw_paths.to_str().map_or_default(|text| {
            text.split(':')
                .filter(|segment| !segment.is_empty())
                .map(PathBuf::from)
                .collect()
        })
    }
}

/// Advances [`ExecTokenizerState`] by one character from a freedesktop `Exec=` line.
fn step_exec_tokenizer(state: &mut ExecTokenizerState, character: char) {
    if state.escaped {
        state.current.push(character);
        state.escaped = false;
        state.token_started = true;
        return;
    }
    if character == '\\' && state.active_quote != Some('\'') {
        state.escaped = true;
        return;
    }
    if let Some(quote) = state.active_quote {
        if character == quote {
            state.active_quote = None;
        } else {
            state.current.push(character);
        }
        return;
    }
    if character == '"' || character == '\'' {
        state.active_quote = Some(character);
        state.token_started = true;
    } else if character.is_ascii_whitespace() {
        if state.token_started {
            state.tokens.push(std::mem::take(&mut state.current));
            state.token_started = false;
        }
    } else {
        state.current.push(character);
        state.token_started = true;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_freedesktop_thumbnailer_and_expands_exec_without_shell() {
        let raw = r#"
[Thumbnailer Entry]
TryExec=/usr/bin/glycin-thumbnailer
Exec=/usr/bin/glycin-thumbnailer --input %u --output %o --size %s --tag "100%%"
MimeType=image/png;image/jpeg;image/webp;
"#;
        let entry =
            parse_thumbnailer_descriptor("glycin-image-rs", raw).expect("parse thumbnailer");
        assert_eq!(entry.id, "glycin-image-rs");
        assert_eq!(
            entry.try_exec.as_deref(),
            Some("/usr/bin/glycin-thumbnailer")
        );
        assert_eq!(
            entry.mime_types,
            vec!["image/png", "image/jpeg", "image/webp"]
        );

        let (program, arguments) = expand_thumbnailer_command(
            &entry.exec_template,
            Path::new("/tmp/my photo.png"),
            "file:///tmp/my%20photo.png",
            Path::new("/tmp/out.png"),
            256,
        )
        .expect("expand command");
        assert_eq!(program, "/usr/bin/glycin-thumbnailer");
        assert_eq!(
            arguments,
            vec![
                "--input",
                "file:///tmp/my%20photo.png",
                "--output",
                "/tmp/out.png",
                "--size",
                "256",
                "--tag",
                "100%",
            ]
        );
    }

    #[test]
    fn resolves_xdg_thumbnailer_and_cache_directories_rejecting_relative_env_paths() {
        let dirs = resolve_linux_thumbnailer_directories(
            Some(Path::new("rel/data")),
            Some(Path::new("/home/alice")),
            Some(OsStr::new("rel/share:/opt/share")),
        );
        assert_eq!(
            dirs,
            vec![
                PathBuf::from("/home/alice/.local/share/thumbnailers"),
                PathBuf::from("/opt/share/thumbnailers"),
            ]
        );
        assert_eq!(
            resolve_freedesktop_thumbnail_cache_dir(
                Some(Path::new("rel/cache")),
                Some(Path::new("/home/alice"))
            ),
            Some(PathBuf::from("/home/alice/.cache/thumbnails"))
        );

        let fallback_dirs = resolve_linux_thumbnailer_directories(
            None,
            None,
            Some(OsStr::new("rel/only::another/rel")),
        );
        assert_eq!(
            fallback_dirs,
            vec![
                PathBuf::from("/usr/local/share/thumbnailers"),
                PathBuf::from("/usr/share/thumbnailers"),
            ]
        );
    }

    #[test]
    fn empty_catalog_returns_unavailable_before_posix_uri_encoding() {
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map_or(0, |duration| duration.as_nanos());
        let empty_dir = std::env::temp_dir().join(format!(
            "stratomicon-linux-empty-{}-{nanos}",
            std::process::id()
        ));
        fs::create_dir_all(&empty_dir).expect("create empty descriptor dir");
        let backend = LinuxOsThumbnailBackend::with_directories_for_test(
            vec![empty_dir.clone()],
            None,
            Duration::from_secs(2),
        );
        let request = OsThumbnailRequest {
            bucket: ThumbnailBucket::Sm,
            canonical_path: PathBuf::from(r"C:\vault\photo.png"),
            file_name: "photo.png".to_owned(),
            mime_type: "image/png".to_owned(),
            mtime_secs: 1,
            output_path: empty_dir.join("out.png"),
            size_bytes: 16,
        };
        let error = backend
            .generate_thumbnail(&request)
            .expect_err("empty thumbnailer catalog must fail with unavailable");
        assert_eq!(error.code(), "thumbnail_os_backend_unavailable");
        let _ = fs::remove_dir_all(empty_dir);
    }

    #[cfg(unix)]
    #[test]
    fn executes_local_thumbnailer_descriptor_and_enforces_strict_timeout() {
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map_or(0, |duration| duration.as_nanos());
        let workspace = std::env::temp_dir().join(format!(
            "stratomicon-linux-thumb-{}-{nanos}",
            std::process::id()
        ));
        let descriptor_dir = workspace.join("thumbnailers");
        fs::create_dir_all(&descriptor_dir).expect("create descriptor dir");
        let input_path = workspace.join("source.png");
        let output_path = workspace.join("out.png");
        let png = stratomicon_plugin::encode_rgba_to_png(2, 2, &[255_u8; 16]).expect("encode png");
        fs::write(&input_path, &png).expect("write input");

        // Descriptor using `/bin/cp` verifies real process execution with `%i` and `%o`.
        fs::write(
            descriptor_dir.join("copy.thumbnailer"),
            "[Thumbnailer Entry]\nTryExec=/bin/cp\nExec=/bin/cp -- %i %o\nMimeType=image/png;\n",
        )
        .expect("write copy descriptor");
        let backend = LinuxOsThumbnailBackend::with_directories_for_test(
            vec![descriptor_dir.clone()],
            None,
            Duration::from_secs(3),
        );
        let request = OsThumbnailRequest {
            bucket: ThumbnailBucket::Sm,
            canonical_path: input_path.clone(),
            file_name: "source.png".to_owned(),
            mime_type: "image/png".to_owned(),
            mtime_secs: 1,
            output_path: output_path.clone(),
            size_bytes: png.len() as u64,
        };
        let outcome = backend
            .generate_thumbnail(&request)
            .expect("copy thumbnailer must succeed");
        assert!(matches!(outcome, OsThumbnailOutcome::Generated { .. }));
        assert_eq!(fs::read(&output_path).expect("read out"), png);

        // Timeout descriptor invoking `/bin/sh -c "sleep 5"` avoids executing a freshly written
        // temp script (preventing Linux ETXTBSY races under parallel `cargo test` forks).
        let slow_dir = workspace.join("slow-thumbnailers");
        fs::create_dir_all(&slow_dir).expect("create slow dir");
        fs::write(
            slow_dir.join("slow.thumbnailer"),
            "[Thumbnailer Entry]\nTryExec=/bin/sh\nExec=/bin/sh -c \"sleep 5\" _ %i %o\nMimeType=image/png;\n",
        )
        .expect("write slow descriptor");
        let slow_backend = LinuxOsThumbnailBackend::with_directories_for_test(
            vec![slow_dir],
            None,
            Duration::from_millis(120),
        );
        let timeout_error = slow_backend
            .generate_thumbnail(&request)
            .expect_err("slow thumbnailer must time out");
        assert_eq!(timeout_error.code(), "thumbnail_timeout");

        let _ = fs::remove_dir_all(workspace);
    }

    #[cfg(unix)]
    #[test]
    fn resolves_freedesktop_mime_aliases_while_preferring_exact_primary_match() {
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map_or(0, |duration| duration.as_nanos());
        let workspace = std::env::temp_dir().join(format!(
            "stratomicon-linux-alias-{}-{nanos}",
            std::process::id()
        ));
        let descriptor_dir = workspace.join("thumbnailers");
        fs::create_dir_all(&descriptor_dir).expect("create descriptor dir");

        let input_path = workspace.join("sample.heic");
        let output_path = workspace.join("out.png");
        let png = stratomicon_plugin::encode_rgba_to_png(2, 2, &[128_u8; 16]).expect("encode png");
        fs::write(&input_path, &png).expect("write input");

        // Descriptor advertises only freedesktop alias MIMEs (`image/heif`, `video/vnd.avi`,
        // `video/mp4`, `image/vnd.microsoft.icon`, `audio/x-opus+ogg`, `application/postscript`).
        fs::write(
            descriptor_dir.join("alias-copy.thumbnailer"),
            concat!(
                "[Thumbnailer Entry]\n",
                "TryExec=/bin/cp\n",
                "Exec=/bin/cp -- %i %o\n",
                "MimeType=image/heif;video/vnd.avi;video/mp4;image/vnd.microsoft.icon;audio/x-opus+ogg;application/postscript;application/vnd.ms-asf;video/vnd.rn-realvideo;video/3gp;\n",
            ),
        )
        .expect("write alias descriptor");

        let backend = LinuxOsThumbnailBackend::with_directories_for_test(
            vec![descriptor_dir.clone()],
            None,
            Duration::from_secs(3),
        );

        for (file_name, primary_mime) in [
            ("sample.heic", "image/heic"),
            ("clip.avi", "video/x-msvideo"),
            ("apple.m4v", "video/x-m4v"),
            ("windows.wmv", "video/x-ms-wmv"),
            ("mobile.3gp", "video/3gpp"),
            ("real.rm", "application/vnd.rn-realmedia"),
            ("favicon.ico", "image/x-icon"),
            ("voice.opus", "audio/opus"),
            ("vector.eps", "image/x-eps"),
        ] {
            let _ = fs::remove_file(&output_path);
            let request = OsThumbnailRequest {
                bucket: ThumbnailBucket::Sm,
                canonical_path: input_path.clone(),
                file_name: file_name.to_owned(),
                mime_type: primary_mime.to_owned(),
                mtime_secs: 1,
                output_path: output_path.clone(),
                size_bytes: png.len() as u64,
            };
            let outcome = backend
                .generate_thumbnail(&request)
                .expect("alias-matched thumbnailer must succeed");
            assert!(
                matches!(
                    outcome,
                    OsThumbnailOutcome::Generated { ref provider_id, .. }
                        if provider_id == "os:linux:alias-copy"
                ),
                "expected alias-copy match for {primary_mime}"
            );
        }

        // Adding an exact primary descriptor for `image/heic` must take precedence over `image/heif`.
        fs::write(
            descriptor_dir.join("exact-heic.thumbnailer"),
            "[Thumbnailer Entry]\nTryExec=/bin/cp\nExec=/bin/cp -- %i %o\nMimeType=image/heic;\n",
        )
        .expect("write exact heic descriptor");
        let fresh_backend = LinuxOsThumbnailBackend::with_directories_for_test(
            vec![descriptor_dir],
            None,
            Duration::from_secs(3),
        );
        let _ = fs::remove_file(&output_path);
        let exact_outcome = fresh_backend
            .generate_thumbnail(&OsThumbnailRequest {
                bucket: ThumbnailBucket::Sm,
                canonical_path: input_path,
                file_name: "sample.heic".to_owned(),
                mime_type: "image/heic".to_owned(),
                mtime_secs: 1,
                output_path,
                size_bytes: png.len() as u64,
            })
            .expect("exact heic descriptor must succeed");
        assert!(
            matches!(
                exact_outcome,
                OsThumbnailOutcome::Generated { ref provider_id, .. }
                    if provider_id == "os:linux:exact-heic"
            ),
            "exact primary MIME descriptor must take precedence over alias fallback"
        );

        let _ = fs::remove_dir_all(workspace);
    }

    #[cfg(unix)]
    #[test]
    fn executable_exists_requires_unix_execute_bits_and_falls_back_with_bounded_stderr() {
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map_or(0, |duration| duration.as_nanos());
        let workspace = std::env::temp_dir().join(format!(
            "stratomicon-linux-fallback-{}-{nanos}",
            std::process::id()
        ));
        let descriptor_dir = workspace.join("thumbnailers");
        fs::create_dir_all(&descriptor_dir).expect("create descriptor dir");
        let input_path = workspace.join("sample.png");
        let output_path = workspace.join("out.png");
        let png = stratomicon_plugin::encode_rgba_to_png(2, 2, &[64_u8; 16]).expect("encode png");
        fs::write(&input_path, &png).expect("write input");

        // 1. Non-executable regular file (`0o644`) must NOT satisfy `executable_exists`.
        let non_exec = workspace.join("non-exec.sh");
        fs::write(&non_exec, "#!/bin/sh\nexit 0\n").expect("write non-exec script");
        {
            let mut perms = fs::metadata(&non_exec).expect("stat").permissions();
            perms.set_mode(0o644);
            fs::set_permissions(&non_exec, perms).expect("chmod 0644");
        }
        assert!(
            !executable_exists(&non_exec.to_string_lossy(), None),
            "regular file without Unix execute bits must be rejected"
        );

        // 2. Failing primary thumbnailer writing noisy stderr must fall back to secondary thumbnailer.
        let fail_script = workspace.join("01-fail.sh");
        fs::write(
            &fail_script,
            "#!/bin/sh\nprintf 'primary-codec-failure\\nline2\\tboom' >&2\nexit 7\n",
        )
        .expect("write fail script");
        {
            let mut perms = fs::metadata(&fail_script).expect("stat").permissions();
            perms.set_mode(0o755);
            fs::set_permissions(&fail_script, perms).expect("chmod 0755");
        }
        fs::write(
            descriptor_dir.join("01-primary-fail.thumbnailer"),
            format!(
                "[Thumbnailer Entry]\nTryExec={}\nExec={} %i %o\nMimeType=image/png;\n",
                fail_script.to_string_lossy(),
                fail_script.to_string_lossy()
            ),
        )
        .expect("write failing primary descriptor");
        fs::write(
            descriptor_dir.join("02-secondary-copy.thumbnailer"),
            "[Thumbnailer Entry]\nTryExec=/bin/cp\nExec=/bin/cp -- %i %o\nMimeType=image/png;\n",
        )
        .expect("write secondary descriptor");

        let fallback_backend = LinuxOsThumbnailBackend::with_directories_for_test(
            vec![descriptor_dir.clone()],
            None,
            Duration::from_secs(3),
        );
        let request = OsThumbnailRequest {
            bucket: ThumbnailBucket::Sm,
            canonical_path: input_path.clone(),
            file_name: "sample.png".to_owned(),
            mime_type: "image/png".to_owned(),
            mtime_secs: 1,
            output_path: output_path.clone(),
            size_bytes: png.len() as u64,
        };
        let outcome = fallback_backend
            .generate_thumbnail(&request)
            .expect("secondary thumbnailer must recover after primary exits non-zero");
        assert!(
            matches!(
                outcome,
                OsThumbnailOutcome::Generated { ref provider_id, .. }
                    if provider_id == "os:linux:02-secondary-copy"
            ),
            "expected fallback to 02-secondary-copy, got {outcome:?}"
        );

        // 3. Single failing thumbnailer must surface bounded sanitized stderr (`<= 512 B`).
        let fail_only_dir = workspace.join("fail-only");
        fs::create_dir_all(&fail_only_dir).expect("create fail-only dir");
        let loud_fail_script = workspace.join("loud-fail.sh");
        let loud_payload = "E".repeat(1024);
        fs::write(
            &loud_fail_script,
            format!("#!/bin/sh\nprintf 'bad-codec\\n{loud_payload}' >&2\nexit 9\n"),
        )
        .expect("write loud fail script");
        {
            let mut perms = fs::metadata(&loud_fail_script).expect("stat").permissions();
            perms.set_mode(0o755);
            fs::set_permissions(&loud_fail_script, perms).expect("chmod 0755");
        }
        fs::write(
            fail_only_dir.join("loud.thumbnailer"),
            format!(
                "[Thumbnailer Entry]\nTryExec={}\nExec={} %i %o\nMimeType=image/png;\n",
                loud_fail_script.to_string_lossy(),
                loud_fail_script.to_string_lossy()
            ),
        )
        .expect("write loud descriptor");
        let fail_backend = LinuxOsThumbnailBackend::with_directories_for_test(
            vec![fail_only_dir],
            None,
            Duration::from_secs(3),
        );
        let failure = fail_backend
            .generate_thumbnail(&request)
            .expect_err("failing thumbnailer must return error");
        assert!(
            matches!(
                &failure,
                CoreError::ThumbnailOsBackendFailed { detail }
                    if detail.contains("bad-codec")
                        && !detail.contains('\n')
                        && detail.len() <= MAX_SUBPROCESS_ERROR_BYTES
            ),
            "expected bounded single-line ThumbnailOsBackendFailed containing stderr, got {failure:?}"
        );

        let _ = fs::remove_dir_all(workspace);
    }

    #[cfg(unix)]
    #[test]
    fn symlinked_thumbnailer_dir_symlinked_output_and_grandchild_timeout_are_hardened() {
        use std::os::unix::fs::symlink;

        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map_or(0, |duration| duration.as_nanos());
        let workspace = std::env::temp_dir().join(format!(
            "stratomicon-linux-hardened-{}-{nanos}",
            std::process::id()
        ));
        let real_dir = workspace.join("real-thumbnailers");
        let linked_dir = workspace.join("linked-thumbnailers");
        fs::create_dir_all(&real_dir).expect("create real dir");
        fs::write(
            real_dir.join("copy.thumbnailer"),
            "[Thumbnailer Entry]\nTryExec=/bin/cp\nExec=/bin/cp -- %i %o\nMimeType=image/png;\n",
        )
        .expect("write descriptor");
        symlink(&real_dir, &linked_dir).expect("symlink thumbnailer dir");

        // 1. Symlinked XDG thumbnailers directory must be skipped cleanly.
        let catalog = scan_thumbnailer_directories(&[linked_dir]);
        assert_eq!(
            catalog.entry_count, 0,
            "symlinked thumbnailers directory must be skipped"
        );

        // 2. Thumbnailer creating a symlink at output_path must be rejected as ThumbnailInvalidOutput.
        let symlink_out_dir = workspace.join("symlink-out-thumbnailers");
        fs::create_dir_all(&symlink_out_dir).expect("create symlink out dir");
        let victim = workspace.join("victim.png");
        let png = stratomicon_plugin::encode_rgba_to_png(2, 2, &[255_u8; 16]).expect("encode png");
        fs::write(&victim, &png).expect("write victim");
        fs::write(
            symlink_out_dir.join("ln.thumbnailer"),
            "[Thumbnailer Entry]\nTryExec=/bin/ln\nExec=/bin/ln -s %i %o\nMimeType=image/png;\n",
        )
        .expect("write ln descriptor");
        let output_path = workspace.join("out.png");
        let symlink_backend = LinuxOsThumbnailBackend::with_directories_for_test(
            vec![symlink_out_dir],
            None,
            Duration::from_secs(3),
        );
        let symlink_err = symlink_backend
            .generate_thumbnail(&OsThumbnailRequest {
                bucket: ThumbnailBucket::Sm,
                canonical_path: victim.clone(),
                file_name: "victim.png".to_owned(),
                mime_type: "image/png".to_owned(),
                mtime_secs: 1,
                output_path: output_path.clone(),
                size_bytes: png.len() as u64,
            })
            .expect_err("symlinked thumbnailer output must fail");
        assert!(matches!(symlink_err, CoreError::ThumbnailInvalidOutput));

        // 3. Process-group kill + bounded stderr drain must not hang when a grandchild inherits stderr.
        let grandchild_dir = workspace.join("grandchild-thumbnailers");
        fs::create_dir_all(&grandchild_dir).expect("create grandchild dir");
        fs::write(
            grandchild_dir.join("grandchild.thumbnailer"),
            "[Thumbnailer Entry]\nTryExec=/bin/sh\nExec=/bin/sh -c \"sleep 30 & sleep 30\" _ %i %o\nMimeType=image/png;\n",
        )
        .expect("write grandchild descriptor");
        let grandchild_backend = LinuxOsThumbnailBackend::with_directories_for_test(
            vec![grandchild_dir],
            None,
            Duration::from_millis(120),
        );
        let started = Instant::now();
        let timeout_err = grandchild_backend
            .generate_thumbnail(&OsThumbnailRequest {
                bucket: ThumbnailBucket::Sm,
                canonical_path: victim,
                file_name: "victim.png".to_owned(),
                mime_type: "image/png".to_owned(),
                mtime_secs: 1,
                output_path,
                size_bytes: png.len() as u64,
            })
            .expect_err("grandchild sleep must time out");
        assert!(matches!(timeout_err, CoreError::ThumbnailTimeout));
        assert!(
            started.elapsed() < Duration::from_secs(3),
            "process-group termination must not deadlock on grandchild stderr"
        );

        let _ = fs::remove_dir_all(workspace);
    }
}
