// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Native platform capabilities, OS file dialogs, external handoff, and desktop window IPC commands.

use std::collections::BTreeMap;

#[cfg(test)]
use serde_json::Value as JsonValue;
#[cfg(not(target_os = "android"))]
use stratomicon_core::{ConfigScope, ConfigValue};
#[cfg(not(target_os = "android"))]
use tauri::Manager;
use tauri::{AppHandle, State, WebviewWindow};

use crate::commands;
use crate::dto::WindowStateDto;
use crate::ipc::{AppState, IpcError};
use crate::platform_os::{self, FilePickerOptionsDto, PlatformCapabilitiesDto};

/// Applies the configured `app.window_frame` decoration state to the main desktop window.
pub(crate) fn apply_configured_window_frame(app_handle: &AppHandle, state: &AppState) {
    let frame_mode = configured_window_frame_mode(state);
    apply_window_frame_mode(app_handle, frame_mode);
}

/// Applies a resolved desktop window frame mode (`"custom"` or `"native"`) to the main window.
pub(crate) fn apply_window_frame_mode(app_handle: &AppHandle, frame_mode: &str) {
    #[cfg(not(target_os = "android"))]
    {
        if let Some(window) = app_handle.get_webview_window("main") {
            let _ = window.set_decorations(frame_mode == "native");
        }
    }
    #[cfg(target_os = "android")]
    {
        let _ = (app_handle, frame_mode);
    }
}

/// Reads the canonical desktop window frame mode directly from `section "app"` without cloning config.
pub(crate) fn configured_window_frame_mode(state: &AppState) -> &'static str {
    #[cfg(not(target_os = "android"))]
    {
        let app_scope = ConfigScope::Module("app".to_owned());
        match state
            .core()
            .get_config_option(&app_scope, "window_frame")
            .ok()
            .flatten()
        {
            Some(ConfigValue::String(raw)) if raw.trim().eq_ignore_ascii_case("native") => "native",
            _ => "custom",
        }
    }
    #[cfg(target_os = "android")]
    {
        let _ = state;
        "native"
    }
}

/// Handles the `get_platform_capabilities` IPC command reporting native OS integration support.
#[tauri::command]
pub(crate) fn get_platform_capabilities() -> PlatformCapabilitiesDto {
    let capabilities = platform_os::current_platform_capabilities();
    commands::log_debug(
        "transport",
        "Handled get_platform_capabilities IPC request.",
    );
    capabilities
}

/// Handles the `open_file_externally` IPC command for validated files inside the active vault.
#[tauri::command]
pub(crate) async fn open_file_externally(
    relative_path: String,
    app_handle: AppHandle,
    state: State<'_, AppState>,
) -> Result<(), IpcError> {
    let app_state = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        let absolute_path = app_state.core().resolve_vault_file_path(&relative_path)?;
        let outcome = platform_os::open_path_externally(&app_handle, &absolute_path);
        record_external_open_log(&app_state, "transport.open_file_externally", &outcome);
        outcome
    })
    .await
    .map_err(|_| IpcError::ExternalOpenFailed)??;
    commands::log_debug("transport", "Handled open_file_externally IPC request.");
    Ok(())
}

/// Handles the `pick_file` IPC command without blocking the `WebView` event loop.
#[tauri::command]
pub(crate) async fn pick_file(
    options: Option<FilePickerOptionsDto>,
    app_handle: AppHandle,
) -> Result<Option<String>, IpcError> {
    let picker_options = options.unwrap_or_default();
    let selected = tauri::async_runtime::spawn_blocking(move || {
        platform_os::pick_file(&app_handle, &picker_options)
    })
    .await
    .map_err(|_| IpcError::FilePickerUnavailable)??;
    commands::log_debug("transport", "Handled pick_file IPC request.");
    Ok(selected)
}

/// Handles the `pick_files` IPC command without blocking the `WebView` event loop.
#[tauri::command]
pub(crate) async fn pick_files(
    options: Option<FilePickerOptionsDto>,
    app_handle: AppHandle,
) -> Result<Vec<String>, IpcError> {
    let picker_options = options.unwrap_or_default();
    let selected = tauri::async_runtime::spawn_blocking(move || {
        platform_os::pick_files(&app_handle, &picker_options)
    })
    .await
    .map_err(|_| IpcError::FilePickerUnavailable)??;
    commands::log_debug("transport", "Handled pick_files IPC request.");
    Ok(selected)
}

/// Handles the `pick_folder` IPC command without blocking the `WebView` event loop.
#[tauri::command]
pub(crate) async fn pick_folder(
    initial_path: Option<String>,
    title: Option<String>,
    app_handle: AppHandle,
) -> Result<Option<String>, IpcError> {
    let selected = tauri::async_runtime::spawn_blocking(move || {
        platform_os::pick_folder(&app_handle, initial_path.as_deref(), title.as_deref())
    })
    .await
    .map_err(|_| IpcError::FolderPickerUnavailable)??;
    commands::log_debug("transport", "Handled pick_folder IPC request.");
    Ok(selected)
}

/// Resolves the canonical desktop window frame mode (`"custom"` or `"native"`) from module config.
#[cfg(test)]
pub(crate) fn resolve_window_frame_mode_from_modules(
    modules: &BTreeMap<String, BTreeMap<String, JsonValue>>,
) -> &'static str {
    let raw = modules
        .get("app")
        .and_then(|section| section.get("window_frame"))
        .and_then(JsonValue::as_str)
        .unwrap_or("custom");
    if raw.trim().eq_ignore_ascii_case("native") {
        "native"
    } else {
        "custom"
    }
}

/// Handles the `reveal_file_in_explorer` IPC command for verified files inside the active vault.
#[tauri::command]
pub(crate) async fn reveal_file_in_explorer(
    relative_path: String,
    app_handle: AppHandle,
    state: State<'_, AppState>,
) -> Result<(), IpcError> {
    let app_state = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        let absolute_path = app_state.core().resolve_vault_file_path(&relative_path)?;
        let outcome = platform_os::reveal_file_in_explorer(&app_handle, &absolute_path);
        record_external_open_log(&app_state, "transport.reveal_file_in_explorer", &outcome);
        outcome
    })
    .await
    .map_err(|_| IpcError::ExternalOpenFailed)??;
    commands::log_debug("transport", "Handled reveal_file_in_explorer IPC request.");
    Ok(())
}

/// Handles the `reveal_vault_in_explorer` IPC command.
#[tauri::command]
pub(crate) async fn reveal_vault_in_explorer(
    vault_id: String,
    app_handle: AppHandle,
    state: State<'_, AppState>,
) -> Result<(), IpcError> {
    let app_state = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        let directory = app_state.core().resolve_vault_directory_path(&vault_id)?;
        let outcome = platform_os::reveal_directory_in_explorer(&app_handle, &directory);
        record_external_open_log(&app_state, "transport.reveal_vault_in_explorer", &outcome);
        outcome
    })
    .await
    .map_err(|_| IpcError::ExternalOpenFailed)??;
    commands::log_debug("transport", "Handled reveal_vault_in_explorer IPC request.");
    Ok(())
}

/// Handles the `save_file` IPC command without blocking the `WebView` event loop.
#[tauri::command]
pub(crate) async fn save_file(
    options: Option<FilePickerOptionsDto>,
    app_handle: AppHandle,
) -> Result<Option<String>, IpcError> {
    let picker_options = options.unwrap_or_default();
    let selected = tauri::async_runtime::spawn_blocking(move || {
        platform_os::save_file(&app_handle, &picker_options)
    })
    .await
    .map_err(|_| IpcError::FilePickerUnavailable)??;
    commands::log_debug("transport", "Handled save_file IPC request.");
    Ok(selected)
}

/// Closes the main desktop window cleanly (no-op on Android).
#[tauri::command]
#[allow(clippy::needless_pass_by_value)]
pub(crate) fn window_close(window: WebviewWindow) {
    #[cfg(not(target_os = "android"))]
    {
        let _ = window.close();
    }
    #[cfg(target_os = "android")]
    {
        let _ = window;
    }
}

/// Returns the current desktop/mobile window frame and maximize state.
#[tauri::command]
#[allow(clippy::needless_pass_by_value)]
pub(crate) fn window_get_state(
    window: WebviewWindow,
    state: State<'_, AppState>,
) -> WindowStateDto {
    build_window_state(&window, state.inner())
}

/// Minimizes the main desktop window (no-op on Android).
#[tauri::command]
#[allow(clippy::needless_pass_by_value)]
pub(crate) fn window_minimize(window: WebviewWindow) {
    #[cfg(not(target_os = "android"))]
    {
        let _ = window.minimize();
    }
    #[cfg(target_os = "android")]
    {
        let _ = window;
    }
}

/// Begins an OS-native drag operation on the main desktop window (no-op on Android).
#[tauri::command]
#[allow(clippy::needless_pass_by_value)]
pub(crate) fn window_start_dragging(window: WebviewWindow) {
    #[cfg(not(target_os = "android"))]
    {
        let _ = window.start_dragging();
    }
    #[cfg(target_os = "android")]
    {
        let _ = window;
    }
}

/// Toggles maximized state on the main desktop window and returns the updated state.
#[tauri::command]
#[allow(clippy::needless_pass_by_value)]
pub(crate) fn window_toggle_maximize(
    window: WebviewWindow,
    state: State<'_, AppState>,
) -> WindowStateDto {
    #[cfg(not(target_os = "android"))]
    {
        if window.is_maximized().unwrap_or(false) {
            let _ = window.unmaximize();
        } else {
            let _ = window.maximize();
        }
    }
    build_window_state(&window, state.inner())
}

/// Builds a [`WindowStateDto`] reflecting live desktop window decorations and maximize state.
fn build_window_state(window: &WebviewWindow, state: &AppState) -> WindowStateDto {
    #[cfg(not(target_os = "android"))]
    {
        let frame_mode = configured_window_frame_mode(state).to_owned();
        let decorated = window
            .is_decorated()
            .unwrap_or_else(|_| frame_mode == "native");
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
            maximized: false,
            platform: "android",
        }
    }
}

/// Emits a structured `TRANSPORT` diagnostic log entry for external open or explorer operations.
fn record_external_open_log(state: &AppState, event: &str, outcome: &Result<(), IpcError>) {
    let mut fields = BTreeMap::new();
    fields.insert(
        "platform".to_owned(),
        platform_os::current_platform_capabilities()
            .platform()
            .to_owned(),
    );
    match outcome {
        Ok(()) => {
            fields.insert("outcome".to_owned(), "ok".to_owned());
            let _ = state
                .core()
                .log_event("info", "transport", event, &fields, None);
        }
        Err(error) => {
            fields.insert("outcome".to_owned(), error.code().to_owned());
            let _ = state.core().log_event(
                "warn",
                "transport",
                event,
                &fields,
                Some(error.public_message()),
            );
        }
    }
}
