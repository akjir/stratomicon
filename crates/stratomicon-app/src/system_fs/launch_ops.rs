// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Desktop OS application launch, MIME essence resolution, and terminal emulator launch (`os:launch`).

#[cfg(target_os = "linux")]
use std::env;
#[cfg(any(target_os = "linux", target_os = "windows", test))]
use std::ffi::OsStr;
#[cfg(target_os = "windows")]
use std::os::windows::process::CommandExt;
use std::path::Path;
#[cfg(any(target_os = "linux", target_os = "windows", test))]
use std::process::{Command, Stdio};
#[cfg(unix)]
use std::thread;

#[cfg(target_os = "linux")]
use stratomicon_library::is_forbidden_control_or_bidi;
use stratomicon_library::{mime_type_for_path, split_file_name_stem_extension};
use tauri::AppHandle;
use tauri_plugin_opener::OpenerExt;

use crate::error::IpcError;

use super::dto::SystemAppInfoDto;
#[cfg(target_os = "linux")]
use super::linux_desktop_apps;
use super::shared::{path_exists_no_follow, validate_system_path};

/// Common desktop file extensions mapped to bare XDG MIME types beyond web asset types.
const DESKTOP_MIME_TABLE: &[(&str, &str)] = &[
    (".7z", "application/x-7z-compressed"),
    (".avi", "video/x-msvideo"),
    (".avif", "image/avif"),
    (".bmp", "image/bmp"),
    (".bz2", "application/x-bzip2"),
    (".c", "text/plain"),
    (".cc", "text/plain"),
    (".cpp", "text/plain"),
    (".csv", "text/csv"),
    (
        ".docx",
        "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    ),
    (".flac", "audio/flac"),
    (".gif", "image/gif"),
    (".go", "text/plain"),
    (".gz", "application/gzip"),
    (".h", "text/plain"),
    (".hpp", "text/plain"),
    (".java", "text/plain"),
    (".jsx", "text/javascript"),
    (".kt", "text/plain"),
    (".m4a", "audio/mp4"),
    (".mkv", "video/x-matroska"),
    (".mov", "video/quicktime"),
    (".mp3", "audio/mpeg"),
    (".mp4", "video/mp4"),
    (".odt", "application/vnd.oasis.opendocument.text"),
    (".ogg", "audio/ogg"),
    (".opus", "audio/opus"),
    (".py", "text/plain"),
    (".qml", "text/plain"),
    (".rar", "application/vnd.rar"),
    (".rs", "text/plain"),
    (".rtf", "application/rtf"),
    (".sh", "text/plain"),
    (".sql", "text/plain"),
    (".tar", "application/x-tar"),
    (".tgz", "application/gzip"),
    (".toml", "text/plain"),
    (".ts", "text/plain"),
    (".tsx", "text/plain"),
    (".wav", "audio/wav"),
    (".webm", "video/webm"),
    (".webp", "image/webp"),
    (".xml", "application/xml"),
    (".xz", "application/x-xz"),
    (".yaml", "text/plain"),
    (".yml", "text/plain"),
    (".zip", "application/zip"),
];

/// Win32 process creation flag allocating a dedicated interactive console window (`CREATE_NEW_CONSOLE`).
#[cfg(target_os = "windows")]
const WINDOWS_CREATE_NEW_CONSOLE: u32 = 0x0000_0010;

/// Constant `wt.exe` arguments selecting the inherited working directory without passing untrusted
/// path strings through Windows Terminal's `;` subcommand parser.
#[cfg(any(target_os = "windows", test))]
const WINDOWS_TERMINAL_ARGS: &[&str] = &["-d", "."];

/// Lists OS applications registered to open `raw_path` based on its MIME type.
///
/// # Errors
///
/// Returns [`IpcError`] when `raw_path` fails validation or does not exist.
pub(super) fn list_open_with_apps(raw_path: &str) -> Result<Vec<SystemAppInfoDto>, IpcError> {
    let path = validate_system_path(raw_path)?;
    if !path_exists_no_follow(&path) {
        return Err(IpcError::SystemFsNotFound);
    }
    let file_name = path
        .file_name()
        .map_or_default(|name| name.to_string_lossy().into_owned());
    let mime_type = resolve_desktop_mime_essence(&file_name);
    Ok(discover_apps_for_mime(mime_type))
}

/// Opens a validated directory in the user's preferred desktop terminal emulator without a shell.
///
/// # Errors
///
/// Returns [`IpcError`] when `raw_directory` is invalid/missing or no terminal emulator could spawn.
pub(super) fn open_terminal(raw_directory: &str) -> Result<(), IpcError> {
    let directory = validate_system_path(raw_directory)?;
    if !directory.is_dir() {
        return Err(IpcError::SystemFsNotFound);
    }
    spawn_platform_terminal(&directory)
}

/// Opens `raw_path` using the OS default application (when `app_id` is empty/none) or a chosen app.
///
/// # Errors
///
/// Returns [`IpcError`] when validation fails, the app is unknown, or spawning fails.
pub(super) fn open_with_app(
    raw_path: &str,
    app_id: Option<&str>,
    app_handle: &AppHandle,
) -> Result<(), IpcError> {
    let path = validate_system_path(raw_path)?;
    if !path_exists_no_follow(&path) {
        return Err(IpcError::SystemFsNotFound);
    }
    let cleaned_app_id = app_id.map(str::trim).filter(|value| !value.is_empty());
    let Some(target_app_id) = cleaned_app_id else {
        let path_text = path.to_string_lossy().into_owned();
        return app_handle
            .opener()
            .open_path(path_text, None::<&str>)
            .map_err(|_| IpcError::OsLaunchFailed);
    };
    launch_explicit_app(&path, target_app_id)
}

/// Resolves the bare `type/subtype` MIME essence for OS application lookup without `; charset=...` parameters.
pub(super) fn resolve_desktop_mime_essence(file_name: &str) -> &'static str {
    let raw_mime = mime_type_for_path(file_name);
    let essence = raw_mime.split(';').next().map_or(raw_mime, str::trim);
    if essence != "application/octet-stream" {
        return essence;
    }
    let (_, extension) = split_file_name_stem_extension(file_name);
    if extension.is_empty() {
        return essence;
    }
    for &(known_extension, mime) in DESKTOP_MIME_TABLE {
        if extension.eq_ignore_ascii_case(known_extension) {
            return mime;
        }
    }
    essence
}

/// Constructs a shell-free detached OS [`Command`] with explicit working directory enforcement.
#[cfg(any(target_os = "linux", target_os = "windows", test))]
fn build_detached_command<S: AsRef<OsStr>>(
    program: &str,
    arguments: &[S],
    working_directory: Option<&Path>,
) -> Result<Command, IpcError> {
    let mut command = Command::new(program);
    command
        .args(arguments)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    if let Some(directory) = working_directory {
        if !directory.is_dir() {
            return Err(IpcError::SystemFsNotFound);
        }
        command.current_dir(directory);
    }
    Ok(command)
}

/// Builds the Windows Terminal (`wt.exe`) command using constant `-d .` arguments and an explicit
/// working directory so untrusted `;` characters never reach `wt.exe`'s command-line splitter.
#[cfg(any(target_os = "windows", test))]
fn build_windows_terminal_command(directory: &Path) -> Result<Command, IpcError> {
    build_detached_command("wt.exe", WINDOWS_TERMINAL_ARGS, Some(directory))
}

/// Discovers Linux `.desktop` applications associated with `mime_type`.
#[cfg(target_os = "linux")]
fn discover_apps_for_mime(mime_type: &str) -> Vec<SystemAppInfoDto> {
    linux_desktop_apps::discover_apps_for_mime(mime_type)
}

/// Fallback empty app discovery on Windows (default open via `tauri-plugin-opener` remains supported).
#[cfg(not(target_os = "linux"))]
fn discover_apps_for_mime(_mime_type: &str) -> Vec<SystemAppInfoDto> {
    Vec::new()
}

/// Launches a validated `.desktop` application on Linux without invoking a shell.
#[cfg(target_os = "linux")]
fn launch_explicit_app(path: &Path, desktop_id: &str) -> Result<(), IpcError> {
    let (program, expanded_arguments) =
        linux_desktop_apps::resolve_explicit_app_command(path, desktop_id)?;
    spawn_detached(&program, &expanded_arguments, path.parent())
}

/// Rejects explicit app ID launch on non-Linux targets (pass `null` for OS default handler).
#[cfg(not(target_os = "linux"))]
fn launch_explicit_app(_path: &Path, _app_id: &str) -> Result<(), IpcError> {
    Err(IpcError::SystemFsUnsupported)
}

/// Spawns a detached OS process directly via `Command` (never via a shell) and reaps it cleanly on Unix.
#[cfg(target_os = "linux")]
fn spawn_detached(
    program: &str,
    arguments: &[String],
    working_directory: Option<&Path>,
) -> Result<(), IpcError> {
    let command = build_detached_command(program, arguments, working_directory)?;
    spawn_detached_command(command)
}

/// Spawns a prepared detached [`Command`] and reaps the child process asynchronously on Unix.
#[cfg(any(target_os = "linux", target_os = "windows"))]
fn spawn_detached_command(mut command: Command) -> Result<(), IpcError> {
    let mut child = command.spawn().map_err(|_| IpcError::OsLaunchFailed)?;
    #[cfg(unix)]
    let _ = thread::Builder::new()
        .name("stratomicon-child-reaper".to_owned())
        .spawn(move || {
            let _ = child.wait();
        });
    #[cfg(not(unix))]
    let _ = &mut child;
    Ok(())
}

/// Spawns a Linux terminal emulator using `$TERMINAL`, `xdg-terminal-exec`, or known desktop terminals.
#[cfg(target_os = "linux")]
fn spawn_platform_terminal(directory: &Path) -> Result<(), IpcError> {
    if try_spawn_env_terminal(directory) {
        return Ok(());
    }

    let candidates = [
        "xdg-terminal-exec",
        "ghostty",
        "alacritty",
        "kitty",
        "foot",
        "wezterm",
        "gnome-terminal",
        "konsole",
        "xfce4-terminal",
        "xterm",
    ];
    for candidate in candidates {
        match spawn_detached(candidate, &[], Some(directory)) {
            Ok(()) => return Ok(()),
            Err(IpcError::SystemFsNotFound) => return Err(IpcError::SystemFsNotFound),
            Err(_) => {}
        }
    }
    Err(IpcError::OsLaunchFailed)
}

/// Spawns a Windows terminal emulator (`wt.exe`, `pwsh.exe`, `powershell.exe`, or `cmd.exe`).
#[cfg(target_os = "windows")]
fn spawn_platform_terminal(directory: &Path) -> Result<(), IpcError> {
    let terminal_command = build_windows_terminal_command(directory)?;
    if spawn_detached_command(terminal_command).is_ok() {
        return Ok(());
    }
    for candidate in ["pwsh.exe", "powershell.exe", "cmd.exe"] {
        match spawn_windows_console(candidate, directory) {
            Ok(()) => return Ok(()),
            Err(IpcError::SystemFsNotFound) => return Err(IpcError::SystemFsNotFound),
            Err(_) => {}
        }
    }
    Err(IpcError::OsLaunchFailed)
}

/// Fallback terminal launch stub for other desktop targets.
#[cfg(not(any(target_os = "linux", target_os = "windows")))]
fn spawn_platform_terminal(_directory: &Path) -> Result<(), IpcError> {
    Err(IpcError::SystemFsUnsupported)
}

/// Spawns a Windows console shell in a new interactive console window with inherited console stdio.
#[cfg(target_os = "windows")]
fn spawn_windows_console(program: &str, working_directory: &Path) -> Result<(), IpcError> {
    if !working_directory.is_dir() {
        return Err(IpcError::SystemFsNotFound);
    }
    let mut command = Command::new(program);
    command
        .creation_flags(WINDOWS_CREATE_NEW_CONSOLE)
        .current_dir(working_directory);
    let _ = command.spawn().map_err(|_| IpcError::OsLaunchFailed)?;
    Ok(())
}

/// Attempts to spawn the user's configured `$TERMINAL` command inside `directory`.
#[cfg(target_os = "linux")]
fn try_spawn_env_terminal(directory: &Path) -> bool {
    let Ok(env_terminal) = env::var("TERMINAL") else {
        return false;
    };
    let trimmed = env_terminal.trim();
    if trimmed.is_empty() || trimmed.chars().any(is_forbidden_control_or_bidi) {
        return false;
    }
    let tokens = linux_desktop_apps::tokenize_desktop_exec(trimmed);
    let Some((program, arguments)) = tokens.split_first() else {
        return false;
    };
    if program.is_empty() {
        return false;
    }
    spawn_detached(program, arguments, Some(directory)).is_ok()
}

#[cfg(test)]
mod tests {
    use std::fs;
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::time::{SystemTime, UNIX_EPOCH};

    use super::*;

    static LAUNCH_TEST_SEQUENCE: AtomicU64 = AtomicU64::new(0);

    #[test]
    fn windows_terminal_command_uses_dot_dir_and_requires_existing_working_directory() {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("clock after epoch")
            .as_nanos();
        let sequence = LAUNCH_TEST_SEQUENCE.fetch_add(1, Ordering::Relaxed);
        let root = std::env::temp_dir().join(format!(
            "stratomicon-wt-args-{}-{nanos}-{sequence}",
            std::process::id()
        ));
        let semicolon_dir = root.join("proj;new-tab;calc.exe");
        fs::create_dir_all(&semicolon_dir).expect("create semicolon directory");

        let command = build_windows_terminal_command(&semicolon_dir).expect("build wt.exe command");
        let arguments: Vec<String> = command
            .get_args()
            .map(|argument| argument.to_string_lossy().into_owned())
            .collect();
        assert_eq!(command.get_program(), "wt.exe");
        assert_eq!(
            arguments,
            vec!["-d", "."],
            "wt.exe must receive constant `-d .` args without raw directory path or `;`: {arguments:?}"
        );
        assert_eq!(
            command.get_current_dir(),
            Some(semicolon_dir.as_path()),
            "wt.exe must explicitly set current_dir to target directory"
        );

        let missing_dir = root.join("missing-dir");
        let missing_result = build_windows_terminal_command(&missing_dir);
        assert!(
            matches!(missing_result, Err(IpcError::SystemFsNotFound)),
            "missing directory must return SystemFsNotFound instead of omitting current_dir"
        );
        let detached_missing = build_detached_command("terminal", &["--flag"], Some(&missing_dir));
        assert!(
            matches!(detached_missing, Err(IpcError::SystemFsNotFound)),
            "build_detached_command must reject non-existent working directory"
        );

        let _ = fs::remove_dir_all(&root);
    }
}
