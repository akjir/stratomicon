// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Tauri v2 shell for Stratomicon on Windows, Linux, and Android.

#![forbid(unsafe_code)]

mod bootstrap;
mod commands;
mod core_plugins;
mod dto;
mod error;
mod ipc;
mod platform_os;
mod protocol;
mod server_manager;
mod system_fs;
mod window_state;

use std::process;
#[cfg(not(target_os = "android"))]
use std::time::{Duration, Instant};

use stratomicon_core::RuntimeMode;
use tauri::http::Method as HttpMethod;
#[cfg(not(target_os = "android"))]
use tauri::Emitter;
use tauri::Manager;

use crate::ipc::AppState;
use crate::protocol::{
    build_plugin_protocol_http_response, build_plugin_protocol_preflight_response,
    PLUGIN_PROTOCOL_SCHEME,
};
#[cfg(not(target_os = "android"))]
use crate::window_state::{persist_window_state, DebouncedFlushAction, LiveWindowSample};

pub use crate::error::IpcError;

/// Canonical Tauri IPC event channel carrying normalized [`crate::dto::CoreEventEnvelopeDto`] payloads.
pub const CORE_EVENT_IPC_CHANNEL: &str = "stratomicon://core-event";

/// Canonical Tauri IPC event channel notifying the frontend of native desktop close requests so
/// pending workspace state can flush cleanly before the window destroys.
pub const WINDOW_CLOSE_REQUESTED_IPC_CHANNEL: &str = "stratomicon://window-close-requested";

/// Canonical Tauri IPC event channel notifying the frontend when OS maximize/restore state changes.
pub const WINDOW_STATE_CHANGED_IPC_CHANNEL: &str = "stratomicon://window-state-changed";

#[cfg(not(target_os = "android"))]
const WINDOW_CLOSE_FLUSH_FALLBACK_MS: u64 = 700;

/// Launches the Tauri v2 application shell and exits with status 1 on startup failure.
#[cfg_attr(target_os = "android", tauri::mobile_entry_point)]
pub fn run() {
    if let Err(error) = try_run() {
        eprintln!("[error][transport] Failed to launch Stratomicon shell: {error}");
        process::exit(1);
    }
}

/// Builds and runs the configured Tauri v2 application instance.
///
/// # Errors
///
/// Returns [`tauri::Error`] if Tauri fails to initialize the runtime or main webview window.
pub fn try_run() -> Result<(), tauri::Error> {
    commands::log_debug("transport", "Starting Stratomicon Tauri v2 shell.");
    let context = bootstrap::build_runtime_context();
    let app_state = AppState::new(RuntimeMode::LocalVault);

    let builder = tauri::Builder::default()
        .plugin(tauri_plugin_clipboard_manager::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .manage(app_state)
        .on_window_event(handle_window_event)
        .setup(|app| {
            bootstrap::initialize_core_event_bridge(app.handle());
            bootstrap::initialize_config(app.handle());
            bootstrap::initialize_window_state(app.handle());
            bootstrap::initialize_core_plugins(app.handle());
            bootstrap::initialize_embedded_server(app.handle());
            Ok(())
        })
        .register_asynchronous_uri_scheme_protocol(
            PLUGIN_PROTOCOL_SCHEME,
            |context, request, responder| {
                let method = request.method().clone();
                let origin_header = request
                    .headers()
                    .get("origin")
                    .and_then(|value| value.to_str().ok())
                    .map(str::to_owned);
                if method == HttpMethod::OPTIONS {
                    responder.respond(build_plugin_protocol_preflight_response(
                        request.uri().path(),
                        origin_header.as_deref(),
                    ));
                    return;
                }
                let state = context.app_handle().state::<AppState>().inner().clone();
                let uri_path = request.uri().path().to_owned();
                let if_none_match = request
                    .headers()
                    .get("if-none-match")
                    .and_then(|value| value.to_str().ok())
                    .map(str::to_owned);
                let range_header = request
                    .headers()
                    .get("range")
                    .and_then(|value| value.to_str().ok())
                    .map(str::to_owned);
                tauri::async_runtime::spawn_blocking(move || {
                    let response = build_plugin_protocol_http_response(
                        &state,
                        &method,
                        &uri_path,
                        origin_header.as_deref(),
                        if_none_match.as_deref(),
                        range_header.as_deref(),
                    );
                    responder.respond(response);
                });
            },
        );
    commands::register_ipc_handlers(builder).run(context)
}

/// Tracks desktop window geometry/state transitions and intercepts native close requests so
/// pending workspace state and window geometry flush cleanly before the window destroys.
fn handle_window_event(window: &tauri::Window, event: &tauri::WindowEvent) {
    #[cfg(not(target_os = "android"))]
    {
        if window.label() != "main" {
            return;
        }
        match event {
            tauri::WindowEvent::Moved(_) | tauri::WindowEvent::Resized(_) => {
                handle_desktop_window_geometry_event(window);
            }
            tauri::WindowEvent::CloseRequested { api, .. } => {
                handle_desktop_window_close_requested(window, api);
            }
            _ => {}
        }
    }
    #[cfg(target_os = "android")]
    {
        let _ = (window, event);
    }
}

/// Captures final desktop window state on close and orchestrates the bounded frontend flush handshake.
#[cfg(not(target_os = "android"))]
fn handle_desktop_window_close_requested(window: &tauri::Window, api: &tauri::CloseRequestApi) {
    let state = window.state::<AppState>().inner().clone();
    let sample = sample_window_state(window);
    let tracker = state.window_state();
    let _ = tracker.record_explicit_sample(sample);
    let _ = tracker.flush_now();

    if state.is_window_close_allowed() {
        return;
    }
    api.prevent_close();
    if !state.try_begin_window_close_flush() {
        return;
    }
    let _ = window.emit(WINDOW_CLOSE_REQUESTED_IPC_CHANNEL, ());
    let window_handle = window.clone();
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(Duration::from_millis(WINDOW_CLOSE_FLUSH_FALLBACK_MS)).await;
        if !state.is_window_close_allowed() {
            state.mark_window_close_allowed();
            let flush_tracker = state.window_state();
            let _ = tauri::async_runtime::spawn_blocking(move || {
                let _ = flush_tracker.flush_now();
            })
            .await;
            let _ = window_handle.close();
        }
    });
}

/// Records live desktop move/resize changes, schedules coalesced debounced persistence, and emits maximize updates.
#[cfg(not(target_os = "android"))]
fn handle_desktop_window_geometry_event(window: &tauri::Window) {
    let state = window.state::<AppState>().inner().clone();
    let sample = sample_window_state(window);
    let tracker = state.window_state();
    if tracker.record_passive_sample(sample).is_some() && tracker.try_schedule_debounced_flush() {
        let flush_tracker = tracker.clone();
        tauri::async_runtime::spawn(async move {
            loop {
                match flush_tracker.poll_debounced_flush(Instant::now()) {
                    DebouncedFlushAction::Sleep(remaining) => {
                        tokio::time::sleep(remaining).await;
                    }
                    DebouncedFlushAction::Flush(path, snapshot) => {
                        let _ = tauri::async_runtime::spawn_blocking(move || {
                            let _ = persist_window_state(&path, &snapshot);
                        })
                        .await;
                    }
                    DebouncedFlushAction::Done => break,
                }
            }
        });
    }
    if tracker.take_maximized_change(sample.is_maximized) {
        let dto = commands::platform_window::build_window_state_for_window(window, &state);
        let _ = window.emit(WINDOW_STATE_CHANGED_IPC_CHANNEL, dto);
    }
}

/// Samples current OS outer position, inner size, minimized, and maximized flags from `window`.
#[cfg(not(target_os = "android"))]
fn sample_window_state(window: &tauri::Window) -> LiveWindowSample {
    LiveWindowSample {
        inner_size: window
            .inner_size()
            .ok()
            .map(|size| (size.width, size.height)),
        is_maximized: window.is_maximized().unwrap_or(false),
        is_minimized: window.is_minimized().unwrap_or(false),
        outer_position: window
            .outer_position()
            .ok()
            .map(|position| (position.x, position.y)),
    }
}
