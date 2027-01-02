// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Native platform capabilities, OS file dialogs, external handoff, and desktop window IPC commands.

#[cfg(test)]
use std::collections::BTreeMap;

#[cfg(test)]
use serde_json::Value as JsonValue;
use stratomicon_core::{LogLevel, LogSubsystem};
use stratomicon_protocol::CoreBridge;
use tauri::ipc::Response;
#[cfg(not(target_os = "android"))]
use tauri::Manager;
use tauri::{AppHandle, State, WebviewWindow};

use crate::commands;
use crate::dto::{OsMediaSessionUpdateDto, WindowScreenshotDto, WindowStateDto};
use crate::ipc::{AppState, IpcError};
use crate::platform_os::{self, FilePickerOptionsDto, PlatformCapabilitiesDto};
use crate::screenshot;
#[cfg(not(target_os = "android"))]
use crate::window_state::{LiveWindowSample, WindowStartupState, WindowStateTracker};

/// Refreshes the cached `app.window_frame` mode from `CoreApi` and dispatches
/// `window.set_decorations` through serialized OS main-thread execution so concurrent settings
/// updates and resyncs always apply the latest committed frame mode in order.
pub(crate) fn apply_configured_window_frame(app_handle: &AppHandle, state: &AppState) {
    let _ = configured_window_frame_mode(state);
    #[cfg(not(target_os = "android"))]
    {
        let handle = app_handle.clone();
        let _ = app_handle.run_on_main_thread(move || {
            let main_state = handle.state::<AppState>();
            let is_native = main_state.cached_window_frame_mode() == "native";
            if let Some(window) = handle.get_webview_window("main") {
                let _ = window.set_decorations(is_native);
            }
        });
    }
    #[cfg(target_os = "android")]
    {
        let _ = app_handle;
    }
}

/// Reads the canonical desktop window frame mode directly from `global:app` under the
/// [`stratomicon_core::CoreApi`] lock and updates the lock-free atomic cache on [`AppState`]
/// before releasing the lock so concurrent settings updates linearize cleanly.
pub(crate) fn configured_window_frame_mode(state: &AppState) -> &'static str {
    #[cfg(not(target_os = "android"))]
    {
        match state.core().lock_core() {
            Ok(core) => {
                let mode = match core
                    .settings_document()
                    .get_global_str("app", "window_frame")
                {
                    Some(raw) if raw.trim().eq_ignore_ascii_case("native") => "native",
                    _ => "custom",
                };
                state.set_cached_window_frame_mode(mode);
                mode
            }
            Err(_) => state.cached_window_frame_mode(),
        }
    }
    #[cfg(target_os = "android")]
    {
        state.set_cached_window_frame_mode("native");
        "native"
    }
}

/// Handles the `get_media_stream_origin` IPC command returning the lazy Linux loopback media
/// streaming prefix (`None` on Windows and Android).
#[cfg(target_os = "linux")]
#[tauri::command]
pub(crate) async fn get_media_stream_origin(
    state: State<'_, AppState>,
) -> Result<Response, IpcError> {
    commands::run_blocking_ipc(
        state.inner(),
        "transport",
        "Handled get_media_stream_origin IPC request.",
        |app_state| app_state.get_media_stream_origin(),
    )
    .await
}

/// Handles the `get_media_stream_origin` IPC command on non-Linux targets, always returning `None`.
#[cfg(not(target_os = "linux"))]
#[tauri::command]
pub(crate) fn get_media_stream_origin() -> Option<String> {
    None
}

/// Handles the `capture_window_screenshot` IPC command capturing the visible main `WebView` frame
/// off the async executor before any client-side selection overlay mounts.
#[tauri::command]
pub(crate) async fn capture_window_screenshot(
    window: WebviewWindow,
    state: State<'_, AppState>,
) -> Result<Response, IpcError> {
    let core = state.inner().core().clone();
    commands::run_blocking_ipc_for_state_with_error(
        state.inner(),
        IpcError::ScreenshotCaptureFailed,
        "transport",
        "Handled capture_window_screenshot IPC request.",
        move || {
            let outcome = screenshot::capture_main_window_screenshot(&window);
            record_window_screenshot_log(&core, &outcome);
            outcome
        },
    )
    .await
}

/// Handles the `get_platform_capabilities` IPC command reporting native OS integration support.
#[tauri::command]
pub(crate) fn get_platform_capabilities() -> PlatformCapabilitiesDto {
    platform_os::current_platform_capabilities()
}

/// Handles the `media_session_clear` IPC command clearing active native OS media session metadata.
#[tauri::command]
pub(crate) async fn media_session_clear(state: State<'_, AppState>) -> Result<Response, IpcError> {
    commands::run_blocking_ipc(
        state.inner(),
        "transport",
        "Handled media_session_clear IPC request.",
        |app_state| {
            app_state.clear_media_session();
            Ok::<(), IpcError>(())
        },
    )
    .await
}

/// Handles the `media_session_update` IPC command updating native OS media session controls
/// (Linux MPRIS2; no-op on targets backed directly by `navigator.mediaSession`).
#[tauri::command]
pub(crate) async fn media_session_update(
    state_update: OsMediaSessionUpdateDto,
    app_handle: AppHandle,
    state: State<'_, AppState>,
) -> Result<Response, IpcError> {
    commands::run_blocking_ipc(
        state.inner(),
        "transport",
        "Handled media_session_update IPC request.",
        move |app_state| {
            app_state.update_media_session(app_handle, &state_update);
            Ok::<(), IpcError>(())
        },
    )
    .await
}

/// Handles the `open_external_url` IPC command opening a validated `http://`/`https://` URL in the OS browser.
#[tauri::command]
pub(crate) async fn open_external_url(
    url: String,
    app_handle: AppHandle,
    state: State<'_, AppState>,
) -> Result<Response, IpcError> {
    let core = state.inner().core().clone();
    commands::run_blocking_ipc_for_state_with_error(
        state.inner(),
        IpcError::ExternalOpenFailed,
        "transport",
        "Handled open_external_url IPC request.",
        move || {
            let outcome = platform_os::open_url_externally(&app_handle, &url);
            record_external_open_log(&core, "transport.open_external_url", &outcome);
            outcome
        },
    )
    .await
}

/// Handles the `open_file_externally` IPC command for validated files inside the active vault.
#[tauri::command]
pub(crate) async fn open_file_externally(
    relative_path: String,
    app_handle: AppHandle,
    state: State<'_, AppState>,
) -> Result<Response, IpcError> {
    let core = state.inner().core().clone();
    commands::run_blocking_ipc_for_state_with_error(
        state.inner(),
        IpcError::ExternalOpenFailed,
        "transport",
        "Handled open_file_externally IPC request.",
        move || {
            let absolute_path = core.resolve_vault_file_path(&relative_path)?;
            let outcome = platform_os::open_path_externally(&app_handle, &absolute_path);
            record_external_open_log(&core, "transport.open_file_externally", &outcome);
            outcome
        },
    )
    .await
}

/// Handles the `open_local_path_in_file_manager` IPC command revealing a validated local path in the OS file manager.
#[tauri::command]
pub(crate) async fn open_local_path_in_file_manager(
    path: String,
    app_handle: AppHandle,
    state: State<'_, AppState>,
) -> Result<Response, IpcError> {
    let core = state.inner().core().clone();
    commands::run_blocking_ipc_for_state_with_error(
        state.inner(),
        IpcError::ExternalOpenFailed,
        "transport",
        "Handled open_local_path_in_file_manager IPC request.",
        move || {
            let outcome = platform_os::open_local_path_in_file_manager(&app_handle, &path);
            record_external_open_log(&core, "transport.open_local_path_in_file_manager", &outcome);
            outcome
        },
    )
    .await
}

/// Handles the `pick_file` IPC command without blocking the `WebView` event loop.
#[tauri::command]
pub(crate) async fn pick_file(
    options: Option<FilePickerOptionsDto>,
    app_handle: AppHandle,
) -> Result<Response, IpcError> {
    let picker_options = options.unwrap_or_default();
    commands::run_blocking_ipc_with_error(
        IpcError::FilePickerUnavailable,
        "transport",
        "Handled pick_file IPC request.",
        move || platform_os::pick_file(&app_handle, &picker_options),
    )
    .await
}

/// Handles the `pick_files` IPC command without blocking the `WebView` event loop.
#[tauri::command]
pub(crate) async fn pick_files(
    options: Option<FilePickerOptionsDto>,
    app_handle: AppHandle,
) -> Result<Response, IpcError> {
    let picker_options = options.unwrap_or_default();
    commands::run_blocking_ipc_with_error(
        IpcError::FilePickerUnavailable,
        "transport",
        "Handled pick_files IPC request.",
        move || platform_os::pick_files(&app_handle, &picker_options),
    )
    .await
}

/// Handles the `pick_folder` IPC command without blocking the `WebView` event loop.
#[tauri::command]
pub(crate) async fn pick_folder(
    initial_path: Option<String>,
    title: Option<String>,
    app_handle: AppHandle,
) -> Result<Response, IpcError> {
    commands::run_blocking_ipc_with_error(
        IpcError::FolderPickerUnavailable,
        "transport",
        "Handled pick_folder IPC request.",
        move || platform_os::pick_folder(&app_handle, initial_path.as_deref(), title.as_deref()),
    )
    .await
}

/// Resolves the canonical desktop window frame mode (`"custom"` or `"native"`) from global settings.
#[cfg(test)]
pub(crate) fn resolve_window_frame_mode_from_global(
    global_domains: &BTreeMap<String, BTreeMap<String, JsonValue>>,
) -> &'static str {
    let raw = global_domains
        .get("app")
        .and_then(|domain| domain.get("window_frame"))
        .and_then(JsonValue::as_str)
        .unwrap_or("custom");
    if raw.trim().eq_ignore_ascii_case("native") {
        "native"
    } else {
        "custom"
    }
}

/// Handles the `read_clipboard_fingerprint` IPC command returning metadata-only OS clipboard freshness.
#[tauri::command]
pub(crate) async fn read_clipboard_fingerprint(
    app_handle: AppHandle,
    state: State<'_, AppState>,
) -> Result<Response, IpcError> {
    let core = state.inner().core().clone();
    commands::run_blocking_ipc_for_state_with_error(
        state.inner(),
        IpcError::ClipboardReadFailed,
        "transport",
        "Handled read_clipboard_fingerprint IPC request.",
        move || {
            let outcome = platform_os::read_os_clipboard_fingerprint(&app_handle);
            record_clipboard_read_log(
                &core,
                "transport.read_clipboard_fingerprint",
                outcome
                    .as_ref()
                    .map(|fp| (fp.kind, fp.item_count, fp.byte_length)),
            );
            outcome
        },
    )
    .await
}

/// Handles the `read_clipboard_snapshot` IPC command returning bounded OS clipboard text or paths.
#[tauri::command]
pub(crate) async fn read_clipboard_snapshot(
    app_handle: AppHandle,
    state: State<'_, AppState>,
) -> Result<Response, IpcError> {
    let core = state.inner().core().clone();
    commands::run_blocking_ipc_for_state_with_error(
        state.inner(),
        IpcError::ClipboardReadFailed,
        "transport",
        "Handled read_clipboard_snapshot IPC request.",
        move || {
            let outcome = platform_os::read_os_clipboard_snapshot(&app_handle);
            record_clipboard_read_log(
                &core,
                "transport.read_clipboard_snapshot",
                outcome
                    .as_ref()
                    .map(|snap| (snap.kind, snap.item_count, snap.byte_length)),
            );
            outcome
        },
    )
    .await
}

/// Handles the `reveal_file_in_explorer` IPC command for verified files inside the active vault.
#[tauri::command]
pub(crate) async fn reveal_file_in_explorer(
    relative_path: String,
    app_handle: AppHandle,
    state: State<'_, AppState>,
) -> Result<Response, IpcError> {
    let core = state.inner().core().clone();
    commands::run_blocking_ipc_for_state_with_error(
        state.inner(),
        IpcError::ExternalOpenFailed,
        "transport",
        "Handled reveal_file_in_explorer IPC request.",
        move || {
            let absolute_path = core.resolve_vault_file_path(&relative_path)?;
            let outcome = platform_os::reveal_file_in_explorer(&app_handle, &absolute_path);
            record_external_open_log(&core, "transport.reveal_file_in_explorer", &outcome);
            outcome
        },
    )
    .await
}

/// Handles the `reveal_vault_in_explorer` IPC command.
#[tauri::command]
pub(crate) async fn reveal_vault_in_explorer(
    vault_id: String,
    app_handle: AppHandle,
    state: State<'_, AppState>,
) -> Result<Response, IpcError> {
    let core = state.inner().core().clone();
    commands::run_blocking_ipc_for_state_with_error(
        state.inner(),
        IpcError::ExternalOpenFailed,
        "transport",
        "Handled reveal_vault_in_explorer IPC request.",
        move || {
            let directory = core.resolve_vault_directory_path(&vault_id)?;
            let outcome = platform_os::reveal_directory_in_explorer(&app_handle, &directory);
            record_external_open_log(&core, "transport.reveal_vault_in_explorer", &outcome);
            outcome
        },
    )
    .await
}

/// Handles the `save_file` IPC command without blocking the `WebView` event loop.
#[tauri::command]
pub(crate) async fn save_file(
    options: Option<FilePickerOptionsDto>,
    app_handle: AppHandle,
) -> Result<Response, IpcError> {
    let picker_options = options.unwrap_or_default();
    commands::run_blocking_ipc_with_error(
        IpcError::FilePickerUnavailable,
        "transport",
        "Handled save_file IPC request.",
        move || platform_os::save_file(&app_handle, &picker_options),
    )
    .await
}

/// Closes the main desktop window cleanly after flushing window state off the UI thread and
/// allowing close (no-op on Android).
#[tauri::command]
pub(crate) async fn window_close(
    window: WebviewWindow,
    state: State<'_, AppState>,
) -> Result<Response, IpcError> {
    #[cfg(not(target_os = "android"))]
    {
        let tracker = state.window_state();
        let _ = tracker.record_explicit_sample(sample_webview_window(&window));
        let _ = tauri::async_runtime::spawn_blocking(move || {
            let _ = tracker.flush_now();
        })
        .await;
        state.mark_window_close_allowed();
        let _ = window.close();
    }
    #[cfg(target_os = "android")]
    {
        let _ = (window, state);
    }
    commands::encode_ipc_json(&())
}

/// Returns the current desktop/mobile window frame and maximize state.
#[tauri::command]
pub(crate) async fn window_get_state(
    window: WebviewWindow,
    state: State<'_, AppState>,
) -> Result<Response, IpcError> {
    commands::encode_ipc_json(&build_window_state(&window, state.inner()))
}

/// Minimizes the main desktop window and persists the minimized startup state (no-op on Android).
#[tauri::command]
pub(crate) async fn window_minimize(
    window: WebviewWindow,
    state: State<'_, AppState>,
) -> Result<Response, IpcError> {
    #[cfg(not(target_os = "android"))]
    {
        let tracker = state.window_state();
        let pre_sample = sample_webview_window(&window);
        if !pre_sample.is_maximized && !pre_sample.is_minimized {
            let _ = tracker.record_explicit_sample(pre_sample);
        }
        if window.minimize().is_ok()
            && tracker
                .record_explicit_mode(WindowStartupState::Minimized)
                .is_some()
        {
            commands::spawn_blocking_detached(Box::new(move || {
                let _ = tracker.flush_now();
            }));
        }
    }
    #[cfg(target_os = "android")]
    {
        let _ = (window, state);
    }
    commands::encode_ipc_json(&())
}

/// Sets or clears native OS fullscreen mode on the main desktop window without altering saved
/// normal window geometry (no-op on Android).
#[tauri::command]
pub(crate) async fn window_set_fullscreen(
    fullscreen: bool,
    window: WebviewWindow,
    state: State<'_, AppState>,
) -> Result<Response, IpcError> {
    #[cfg(not(target_os = "android"))]
    let dto = {
        let tracker = state.window_state();
        let was_fullscreen = window.is_fullscreen().unwrap_or(false);
        if fullscreen && !was_fullscreen {
            let pre_sample = sample_webview_window(&window);
            if !pre_sample.is_fullscreen && !pre_sample.is_maximized && !pre_sample.is_minimized {
                let _ = tracker.record_explicit_sample(pre_sample);
            }
        }
        let _ = window.set_fullscreen(fullscreen);
        let dto = build_window_state(&window, state.inner());
        let _ = tracker.take_fullscreen_change(dto.fullscreen);
        dto
    };
    #[cfg(target_os = "android")]
    let dto = {
        let _ = fullscreen;
        build_window_state(&window, state.inner())
    };
    commands::encode_ipc_json(&dto)
}

/// Begins an OS-native drag operation on the main desktop window (no-op on Android).
#[tauri::command]
pub(crate) async fn window_start_dragging(window: WebviewWindow) -> Result<Response, IpcError> {
    #[cfg(not(target_os = "android"))]
    {
        let _ = window.start_dragging();
    }
    #[cfg(target_os = "android")]
    {
        let _ = window;
    }
    commands::encode_ipc_json(&())
}

/// Toggles maximized state on the main desktop window, persists updated state, and returns it.
#[tauri::command]
pub(crate) async fn window_toggle_maximize(
    window: WebviewWindow,
    state: State<'_, AppState>,
) -> Result<Response, IpcError> {
    #[cfg(not(target_os = "android"))]
    let dto = {
        let tracker = state.window_state();
        let was_maximized = window.is_maximized().unwrap_or(false);
        let toggle_succeeded = if was_maximized {
            window.unmaximize().is_ok()
        } else {
            let pre_sample = sample_webview_window(&window);
            if !pre_sample.is_minimized {
                let _ = tracker.record_explicit_sample(pre_sample);
            }
            window.maximize().is_ok()
        };
        let dto = build_window_state(&window, state.inner());
        if reconcile_toggle_maximize_tracker(
            &tracker,
            was_maximized,
            toggle_succeeded,
            dto.maximized,
        ) {
            commands::spawn_blocking_detached(Box::new(move || {
                let _ = tracker.flush_now();
            }));
        }
        dto
    };
    #[cfg(target_os = "android")]
    let dto = build_window_state(&window, state.inner());
    commands::encode_ipc_json(&dto)
}

/// Handles the `write_clipboard_files` IPC command writing a bounded local file list to the native
/// OS clipboard off the main UI thread.
#[tauri::command]
pub(crate) async fn write_clipboard_files(
    paths: Vec<String>,
    app_handle: AppHandle,
    state: State<'_, AppState>,
) -> Result<Response, IpcError> {
    let item_count = paths.len();
    let byte_length = paths
        .iter()
        .fold(0_usize, |total, path| total.saturating_add(path.len()));
    let core = state.inner().core().clone();
    let validated_paths = match platform_os::validate_clipboard_file_paths(&paths) {
        Ok(validated) => validated,
        Err(error) => {
            let outcome = Err(error);
            record_clipboard_files_write_log(&core, item_count, byte_length, &outcome);
            return Err(outcome.err().unwrap_or(IpcError::InvalidClipboardFiles));
        }
    };
    commands::run_blocking_ipc_for_state_with_error(
        state.inner(),
        IpcError::ClipboardWriteFailed,
        "transport",
        "Handled write_clipboard_files IPC request.",
        move || {
            let outcome =
                platform_os::write_validated_clipboard_files(&app_handle, &validated_paths);
            record_clipboard_files_write_log(&core, item_count, byte_length, &outcome);
            outcome
        },
    )
    .await
}

/// Handles the `write_clipboard_image` IPC command decoding a bounded PNG Base64 payload and
/// writing it to the native OS clipboard off the main UI thread.
#[tauri::command]
pub(crate) async fn write_clipboard_image(
    png_base64: String,
    app_handle: AppHandle,
    state: State<'_, AppState>,
) -> Result<Response, IpcError> {
    let base64_bytes = png_base64.len();
    let core = state.inner().core().clone();
    commands::run_blocking_ipc_for_state_with_error(
        state.inner(),
        IpcError::ClipboardWriteFailed,
        "transport",
        "Handled write_clipboard_image IPC request.",
        move || match screenshot::validate_and_decode_png_base64(&png_base64) {
            Ok(decoded) => {
                let write_result = platform_os::write_validated_clipboard_image(
                    &app_handle,
                    decoded.width,
                    decoded.height,
                    &decoded.rgba,
                );
                record_clipboard_image_write_log(
                    &core,
                    base64_bytes,
                    decoded.width,
                    decoded.height,
                    &write_result,
                );
                write_result
            }
            Err(error) => {
                let failed = Err(error);
                record_clipboard_image_write_log(&core, base64_bytes, 0, 0, &failed);
                failed
            }
        },
    )
    .await
}

/// Handles the `write_clipboard_text` IPC command writing bounded UTF-8 text to the native OS clipboard.
#[tauri::command]
pub(crate) async fn write_clipboard_text(
    text: String,
    app_handle: AppHandle,
    state: State<'_, AppState>,
) -> Result<Response, IpcError> {
    let byte_length = text.len();
    let core = state.inner().core().clone();
    if let Err(error) = platform_os::validate_clipboard_text(&text) {
        let outcome = Err(error);
        record_clipboard_write_log(&core, byte_length, &outcome);
        return Err(outcome.err().unwrap_or(IpcError::InvalidClipboardText));
    }
    commands::run_blocking_ipc_for_state_with_error(
        state.inner(),
        IpcError::ClipboardWriteFailed,
        "transport",
        "Handled write_clipboard_text IPC request.",
        move || {
            let outcome = platform_os::write_validated_clipboard_text(&app_handle, text);
            record_clipboard_write_log(&core, byte_length, &outcome);
            outcome
        },
    )
    .await
}

/// Builds a [`WindowStateDto`] from a raw desktop [`tauri::Window`] handle without locking `CoreApi`.
#[cfg(not(target_os = "android"))]
pub(crate) fn build_window_state_for_window(
    window: &tauri::Window,
    state: &AppState,
) -> WindowStateDto {
    let frame_mode = state.cached_window_frame_mode().to_owned();
    let decorated = window
        .is_decorated()
        .unwrap_or_else(|_| frame_mode == "native");
    let fullscreen = window.is_fullscreen().unwrap_or(false);
    let maximized = window.is_maximized().unwrap_or(false);
    let platform = if cfg!(target_os = "windows") {
        "windows"
    } else {
        "linux"
    };
    WindowStateDto {
        available: true,
        decorated,
        frame_mode,
        fullscreen,
        maximized,
        platform,
    }
}

/// Builds a [`WindowStateDto`] reflecting live desktop window decorations, fullscreen, and maximize
/// state without acquiring the `CoreApi` mutex on the OS UI thread.
fn build_window_state(window: &WebviewWindow, state: &AppState) -> WindowStateDto {
    #[cfg(not(target_os = "android"))]
    {
        let frame_mode = state.cached_window_frame_mode().to_owned();
        let decorated = window
            .is_decorated()
            .unwrap_or_else(|_| frame_mode == "native");
        let fullscreen = window.is_fullscreen().unwrap_or(false);
        let maximized = window.is_maximized().unwrap_or(false);
        let platform = if cfg!(target_os = "windows") {
            "windows"
        } else {
            "linux"
        };
        WindowStateDto {
            available: true,
            decorated,
            frame_mode,
            fullscreen,
            maximized,
            platform,
        }
    }

    #[cfg(target_os = "android")]
    {
        let _ = (window, state);
        WindowStateDto {
            available: false,
            decorated: true,
            frame_mode: "native".to_owned(),
            fullscreen: false,
            maximized: false,
            platform: "android",
        }
    }
}

/// Synchronizes `tracker` after a maximize/unmaximize toggle using the actual observed
/// `dto.maximized` returned to the caller and the OS call success flag.
///
/// Returns `true` when the persisted startup mode changed and should be flushed to disk.
#[cfg(not(target_os = "android"))]
fn reconcile_toggle_maximize_tracker(
    tracker: &WindowStateTracker,
    was_maximized: bool,
    toggle_succeeded: bool,
    observed_maximized: bool,
) -> bool {
    let _ = tracker.take_maximized_change(observed_maximized);
    if !toggle_succeeded {
        return false;
    }
    let next_mode = if was_maximized {
        WindowStartupState::Normal
    } else {
        WindowStartupState::Maximized
    };
    tracker.record_explicit_mode(next_mode).is_some()
}

/// Emits a structured `TRANSPORT` diagnostic log entry for native clipboard file-list writes
/// without logging raw paths or contents.
///
/// Allocates zero field maps or strings when diagnostic logging is disabled or below threshold.
fn record_clipboard_files_write_log(
    core: &CoreBridge,
    item_count: usize,
    byte_length: usize,
    outcome: &Result<(), IpcError>,
) {
    let (level, outcome_code, message) = match outcome {
        Ok(()) => (LogLevel::Debug, "ok", None),
        Err(error) => (LogLevel::Warn, error.code(), Some(error.public_message())),
    };
    let _ = core.log_event_lazy(
        level,
        LogSubsystem::Transport,
        "transport.write_clipboard_files",
        message,
        |fields| {
            fields.insert("bytes".to_owned(), byte_length.to_string());
            fields.insert("item_count".to_owned(), item_count.to_string());
            fields.insert(
                "platform".to_owned(),
                platform_os::current_platform_capabilities()
                    .platform()
                    .to_owned(),
            );
            fields.insert("outcome".to_owned(), outcome_code.to_owned());
        },
    );
}

/// Emits a structured `TRANSPORT` diagnostic log entry for native clipboard image writes without
/// logging raw image bytes or contents.
fn record_clipboard_image_write_log(
    core: &CoreBridge,
    base64_bytes: usize,
    width: usize,
    height: usize,
    outcome: &Result<(), IpcError>,
) {
    let (level, outcome_code, message) = match outcome {
        Ok(()) => (LogLevel::Debug, "ok", None),
        Err(error) => (LogLevel::Warn, error.code(), Some(error.public_message())),
    };
    let _ = core.log_event_lazy(
        level,
        LogSubsystem::Transport,
        "transport.write_clipboard_image",
        message,
        |fields| {
            fields.insert("bytes".to_owned(), base64_bytes.to_string());
            fields.insert("height".to_owned(), height.to_string());
            fields.insert("width".to_owned(), width.to_string());
            fields.insert(
                "platform".to_owned(),
                platform_os::current_platform_capabilities()
                    .platform()
                    .to_owned(),
            );
            fields.insert("outcome".to_owned(), outcome_code.to_owned());
        },
    );
}

/// Emits a structured `TRANSPORT` diagnostic log entry for native main-window screenshot captures
/// without logging raw pixel or Base64 contents.
fn record_window_screenshot_log(
    core: &CoreBridge,
    outcome: &Result<WindowScreenshotDto, IpcError>,
) {
    let (level, width, height, bytes, outcome_code, message) = match outcome {
        Ok(dto) => (
            LogLevel::Debug,
            dto.width,
            dto.height,
            dto.png_base64.len(),
            "ok",
            None,
        ),
        Err(error) => (
            LogLevel::Warn,
            0,
            0,
            0,
            error.code(),
            Some(error.public_message()),
        ),
    };
    let _ = core.log_event_lazy(
        level,
        LogSubsystem::Transport,
        "transport.capture_window_screenshot",
        message,
        |fields| {
            fields.insert("bytes".to_owned(), bytes.to_string());
            fields.insert("height".to_owned(), height.to_string());
            fields.insert("width".to_owned(), width.to_string());
            fields.insert(
                "platform".to_owned(),
                platform_os::current_platform_capabilities()
                    .platform()
                    .to_owned(),
            );
            fields.insert("outcome".to_owned(), outcome_code.to_owned());
        },
    );
}

/// Emits a structured `TRANSPORT` diagnostic log entry for native clipboard reads without logging content.
fn record_clipboard_read_log(
    core: &CoreBridge,
    event: &str,
    outcome: Result<(&'static str, usize, usize), &IpcError>,
) {
    let (level, kind, item_count, byte_length, outcome_code, message) = match outcome {
        Ok((kind, item_count, byte_length)) => {
            (LogLevel::Debug, kind, item_count, byte_length, "ok", None)
        }
        Err(error) => (
            LogLevel::Warn,
            "error",
            0,
            0,
            error.code(),
            Some(error.public_message()),
        ),
    };
    let _ = core.log_event_lazy(level, LogSubsystem::Transport, event, message, |fields| {
        fields.insert("kind".to_owned(), kind.to_owned());
        fields.insert("item_count".to_owned(), item_count.to_string());
        fields.insert("bytes".to_owned(), byte_length.to_string());
        fields.insert(
            "platform".to_owned(),
            platform_os::current_platform_capabilities()
                .platform()
                .to_owned(),
        );
        fields.insert("outcome".to_owned(), outcome_code.to_owned());
    });
}

/// Emits a structured `TRANSPORT` diagnostic log entry for native clipboard writes without logging content.
///
/// Allocates zero field maps or strings when diagnostic logging is disabled or below the active threshold.
fn record_clipboard_write_log(
    core: &CoreBridge,
    byte_length: usize,
    outcome: &Result<(), IpcError>,
) {
    let (level, outcome_code, message) = match outcome {
        Ok(()) => (LogLevel::Debug, "ok", None),
        Err(error) => (LogLevel::Warn, error.code(), Some(error.public_message())),
    };
    let _ = core.log_event_lazy(
        level,
        LogSubsystem::Transport,
        "transport.write_clipboard_text",
        message,
        |fields| {
            fields.insert("bytes".to_owned(), byte_length.to_string());
            fields.insert(
                "platform".to_owned(),
                platform_os::current_platform_capabilities()
                    .platform()
                    .to_owned(),
            );
            fields.insert("outcome".to_owned(), outcome_code.to_owned());
        },
    );
}

/// Emits a structured `TRANSPORT` diagnostic log entry for external open or explorer operations.
///
/// Allocates zero field maps or strings when diagnostic logging is disabled or below the active threshold.
fn record_external_open_log(core: &CoreBridge, event: &str, outcome: &Result<(), IpcError>) {
    let (level, outcome_code, message) = match outcome {
        Ok(()) => (LogLevel::Info, "ok", None),
        Err(error) => (LogLevel::Warn, error.code(), Some(error.public_message())),
    };
    let _ = core.log_event_lazy(level, LogSubsystem::Transport, event, message, |fields| {
        fields.insert(
            "platform".to_owned(),
            platform_os::current_platform_capabilities()
                .platform()
                .to_owned(),
        );
        fields.insert("outcome".to_owned(), outcome_code.to_owned());
    });
}

/// Samples live outer position, inner size, fullscreen, minimized, and maximized state from a desktop `WebviewWindow`.
#[cfg(not(target_os = "android"))]
fn sample_webview_window(window: &WebviewWindow) -> LiveWindowSample {
    LiveWindowSample {
        inner_size: window
            .inner_size()
            .ok()
            .map(|size| (size.width, size.height)),
        is_fullscreen: window.is_fullscreen().unwrap_or(false),
        is_maximized: window.is_maximized().unwrap_or(false),
        is_minimized: window.is_minimized().unwrap_or(false),
        outer_position: window
            .outer_position()
            .ok()
            .map(|position| (position.x, position.y)),
    }
}

#[cfg(test)]
mod tests {
    use stratomicon_core::{
        RuntimeMode, SettingsBucket, SettingsScope, SettingsValue, SettingsWriteOptions,
    };

    use super::*;

    fn set_device_global(core: &CoreBridge, domain: &str, key: &str, value: SettingsValue) {
        let mut api = core.lock_core().expect("lock core");
        let _ = api
            .settings_set(
                &SettingsScope::global(domain).expect("valid domain"),
                key,
                value,
                SettingsWriteOptions::new(SettingsBucket::Device),
            )
            .expect("set device setting");
    }

    #[test]
    fn record_clipboard_write_log_honors_levels_and_omits_clipboard_content() {
        let state = AppState::new(RuntimeMode::LocalVault);
        let core = state.core();

        // Disabled by default -> zero clipboard lines recorded.
        record_clipboard_write_log(core, 42, &Ok(()));
        record_clipboard_write_log(core, 99, &Err(IpcError::ClipboardTextTooLarge));
        let disabled = core.get_logs().expect("get logs");
        assert!(disabled
            .lines
            .iter()
            .all(|line| !line.text.contains("transport.write_clipboard_text")));

        // Enable at default `info` level: debug `Ok(())` suppressed, warn errors recorded.
        set_device_global(core, "logging", "enabled", SettingsValue::Bool(true));
        set_device_global(
            core,
            "logging",
            "level",
            SettingsValue::String("info".into()),
        );

        record_clipboard_write_log(core, 18, &Ok(()));
        record_clipboard_write_log(core, 1_048_577, &Err(IpcError::ClipboardTextTooLarge));
        record_clipboard_write_log(core, 12, &Err(IpcError::InvalidClipboardText));
        record_clipboard_write_log(core, 24, &Err(IpcError::ClipboardWriteFailed));

        let info_logs = core.get_logs().expect("get info logs");
        let clipboard_lines: Vec<_> = info_logs
            .lines
            .iter()
            .filter(|line| line.text.contains("transport.write_clipboard_text"))
            .collect();
        assert_eq!(clipboard_lines.len(), 3);
        assert_eq!(clipboard_lines[0].level, Some("warn"));
        assert!(clipboard_lines[0]
            .text
            .contains("outcome=clipboard_text_too_large"));
        assert!(clipboard_lines[0].text.contains("bytes=1048577"));
        assert!(clipboard_lines[1]
            .text
            .contains("outcome=invalid_clipboard_text"));
        assert!(clipboard_lines[2]
            .text
            .contains("outcome=clipboard_write_failed"));

        // Lower threshold to `debug`: `Ok(())` entries are recorded with metadata only.
        set_device_global(
            core,
            "logging",
            "level",
            SettingsValue::String("debug".into()),
        );
        record_clipboard_write_log(core, 64, &Ok(()));

        let debug_logs = core.get_logs().expect("get debug logs");
        let ok_line = debug_logs
            .lines
            .iter()
            .rfind(|line| line.text.contains("transport.write_clipboard_text"))
            .expect("debug ok line must be recorded");
        assert_eq!(ok_line.level, Some("debug"));
        assert_eq!(ok_line.source_label.as_deref(), Some("TRANSPORT"));
        assert!(ok_line.text.contains("bytes=64"));
        assert!(ok_line.text.contains("outcome=ok"));
    }

    #[test]
    fn record_clipboard_files_write_log_honors_levels_and_omits_paths() {
        let state = AppState::new(RuntimeMode::LocalVault);
        let core = state.core();

        // Disabled by default -> zero lines recorded.
        record_clipboard_files_write_log(core, 2, 48, &Ok(()));
        record_clipboard_files_write_log(core, 0, 0, &Err(IpcError::InvalidClipboardFiles));
        let disabled = core.get_logs().expect("get logs");
        assert!(disabled
            .lines
            .iter()
            .all(|line| !line.text.contains("transport.write_clipboard_files")));

        set_device_global(core, "logging", "enabled", SettingsValue::Bool(true));
        set_device_global(
            core,
            "logging",
            "level",
            SettingsValue::String("info".into()),
        );

        record_clipboard_files_write_log(core, 2, 48, &Ok(()));
        record_clipboard_files_write_log(core, 1, 20, &Err(IpcError::InvalidClipboardFiles));
        record_clipboard_files_write_log(core, 3, 96, &Err(IpcError::ClipboardWriteFailed));

        let info_logs = core.get_logs().expect("get info logs");
        let lines: Vec<_> = info_logs
            .lines
            .iter()
            .filter(|line| line.text.contains("transport.write_clipboard_files"))
            .collect();
        assert_eq!(lines.len(), 2);
        assert_eq!(lines[0].level, Some("warn"));
        assert!(lines[0].text.contains("outcome=invalid_clipboard_files"));
        assert!(lines[0].text.contains("item_count=1"));
        assert!(lines[0].text.contains("bytes=20"));
        assert!(lines[1].text.contains("outcome=clipboard_write_failed"));
        assert!(lines[1].text.contains("item_count=3"));
        assert!(lines[1].text.contains("bytes=96"));

        set_device_global(
            core,
            "logging",
            "level",
            SettingsValue::String("debug".into()),
        );
        record_clipboard_files_write_log(core, 4, 128, &Ok(()));

        let debug_logs = core.get_logs().expect("get debug logs");
        let ok_line = debug_logs
            .lines
            .iter()
            .rfind(|line| line.text.contains("transport.write_clipboard_files"))
            .expect("debug ok line must be recorded");
        assert_eq!(ok_line.level, Some("debug"));
        assert_eq!(ok_line.source_label.as_deref(), Some("TRANSPORT"));
        assert!(ok_line.text.contains("item_count=4"));
        assert!(ok_line.text.contains("bytes=128"));
        assert!(ok_line.text.contains("outcome=ok"));
    }

    #[test]
    fn record_external_open_log_honors_levels_and_error_codes() {
        let state = AppState::new(RuntimeMode::LocalVault);
        let core = state.core();

        // Disabled by default -> zero lines recorded.
        record_external_open_log(core, "transport.open_file_externally", &Ok(()));
        let disabled = core.get_logs().expect("get logs");
        assert!(disabled
            .lines
            .iter()
            .all(|line| !line.text.contains("transport.open_file_externally")));

        set_device_global(core, "logging", "enabled", SettingsValue::Bool(true));
        set_device_global(
            core,
            "logging",
            "level",
            SettingsValue::String("info".into()),
        );

        record_external_open_log(core, "transport.open_file_externally", &Ok(()));
        record_external_open_log(
            core,
            "transport.reveal_file_in_explorer",
            &Err(IpcError::ExternalOpenFailed),
        );
        record_external_open_log(
            core,
            "transport.reveal_vault_in_explorer",
            &Err(IpcError::ExternalOpenUnsupported),
        );

        let info_logs = core.get_logs().expect("get info logs");
        assert!(info_logs.lines.iter().any(|line| {
            line.level == Some("info")
                && line.text.contains("transport.open_file_externally")
                && line.text.contains("outcome=ok")
        }));
        assert!(info_logs.lines.iter().any(|line| {
            line.level == Some("warn")
                && line.text.contains("transport.reveal_file_in_explorer")
                && line.text.contains("outcome=external_open_failed")
        }));
        assert!(info_logs.lines.iter().any(|line| {
            line.level == Some("warn")
                && line.text.contains("transport.reveal_vault_in_explorer")
                && line.text.contains("outcome=external_open_unsupported")
        }));

        // Raising threshold to `warn` suppresses `Ok(())` info entries while retaining warnings.
        set_device_global(
            core,
            "logging",
            "level",
            SettingsValue::String("warn".into()),
        );
        record_external_open_log(core, "transport.open_file_suppressed", &Ok(()));
        let warn_logs = core.get_logs().expect("get warn logs");
        assert!(warn_logs
            .lines
            .iter()
            .all(|line| !line.text.contains("transport.open_file_suppressed")));
    }

    #[cfg(not(target_os = "android"))]
    #[test]
    fn cached_window_frame_mode_updates_atomically_and_reads_without_locking_core_api() {
        let state = AppState::new(RuntimeMode::LocalVault);
        assert_eq!(state.cached_window_frame_mode(), "custom");

        set_device_global(
            state.core(),
            "app",
            "window_frame",
            SettingsValue::String("native".into()),
        );
        assert_eq!(configured_window_frame_mode(&state), "native");

        // Must return cached mode lock-free while CoreApi mutex is actively held.
        let held_guard = state.core().lock_core().expect("hold CoreApi mutex");
        assert_eq!(state.cached_window_frame_mode(), "native");
        drop(held_guard);

        {
            let mut core = state.core().lock_core().expect("lock core");
            let _ = core
                .settings_remove(
                    &SettingsScope::global("app").expect("app scope"),
                    "window_frame",
                    SettingsWriteOptions::new(SettingsBucket::Device),
                )
                .expect("reset window_frame");
        }
        assert_eq!(configured_window_frame_mode(&state), "custom");
        let held_again = state.core().lock_core().expect("re-lock CoreApi mutex");
        assert_eq!(state.cached_window_frame_mode(), "custom");
        drop(held_again);
    }

    #[cfg(not(target_os = "android"))]
    #[test]
    fn async_maximize_toggle_must_not_suppress_compositor_state_changed_event() {
        let tracker = WindowStateTracker::new();
        tracker.seed_initial_normal_bounds(Some((100, 100)), Some((1280, 800)), false);

        // Async Linux X11/Wayland: maximize() queued Ok(()), immediate dto.maximized is still false.
        assert!(
            reconcile_toggle_maximize_tracker(&tracker, false, true, false),
            "successful maximize toggle must mark startup mode dirty"
        );
        // Compositor finishes maximizing and fires WindowEvent::Resized with is_maximized = true.
        assert!(
            tracker.take_maximized_change(true),
            "Resized handler must emit window-state-changed when toggle returned stale maximized=false"
        );

        // Synchronous platform: unmaximize() succeeds and dto.maximized immediately becomes false.
        assert!(
            reconcile_toggle_maximize_tracker(&tracker, true, true, false),
            "successful unmaximize toggle must mark startup mode dirty"
        );
        assert!(
            !tracker.take_maximized_change(false),
            "duplicate Resized with already-returned maximized=false must stay deduplicated"
        );

        // OS failure: maximize() fails -> must NOT persist unapplied Maximized startup mode.
        assert!(
            !reconcile_toggle_maximize_tracker(&tracker, false, false, false),
            "failed OS maximize toggle must not persist unapplied startup mode"
        );
    }

    #[test]
    fn record_clipboard_image_and_screenshot_logs_honor_levels_and_omit_pixel_data() {
        let state = AppState::new(RuntimeMode::LocalVault);
        let core = state.core();

        record_clipboard_image_write_log(core, 128, 32, 32, &Ok(()));
        record_window_screenshot_log(core, &Err(IpcError::ScreenshotCaptureFailed));
        let disabled = core.get_logs().expect("get disabled logs");
        assert!(disabled.lines.iter().all(|line| {
            !line.text.contains("transport.write_clipboard_image")
                && !line.text.contains("transport.capture_window_screenshot")
        }));

        set_device_global(core, "logging", "enabled", SettingsValue::Bool(true));
        set_device_global(
            core,
            "logging",
            "level",
            SettingsValue::String("debug".into()),
        );

        record_clipboard_image_write_log(core, 256, 64, 48, &Ok(()));
        record_clipboard_image_write_log(core, 999, 0, 0, &Err(IpcError::InvalidClipboardImage));
        record_window_screenshot_log(
            core,
            &Ok(WindowScreenshotDto {
                height: 720,
                png_base64: "iVBORw0KGgoSECRETBYTES".to_owned(),
                scale_factor: 2.0,
                width: 1280,
            }),
        );
        record_window_screenshot_log(core, &Err(IpcError::ScreenshotUnavailable));

        let logs = core.get_logs().expect("get debug logs");
        assert!(logs.lines.iter().any(|line| {
            line.level == Some("debug")
                && line.text.contains("transport.write_clipboard_image")
                && line.text.contains("width=64")
                && line.text.contains("height=48")
                && line.text.contains("outcome=ok")
        }));
        assert!(logs.lines.iter().any(|line| {
            line.level == Some("warn")
                && line.text.contains("transport.write_clipboard_image")
                && line.text.contains("outcome=invalid_clipboard_image")
        }));
        assert!(logs.lines.iter().any(|line| {
            line.level == Some("debug")
                && line.text.contains("transport.capture_window_screenshot")
                && line.text.contains("width=1280")
                && line.text.contains("height=720")
                && line.text.contains("outcome=ok")
                && !line.text.contains("SECRETBYTES")
        }));
        assert!(logs.lines.iter().any(|line| {
            line.level == Some("warn")
                && line.text.contains("transport.capture_window_screenshot")
                && line.text.contains("outcome=screenshot_unavailable")
        }));
    }
}
