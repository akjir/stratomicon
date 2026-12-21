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

use std::process;
#[cfg(not(target_os = "android"))]
use std::thread;
#[cfg(not(target_os = "android"))]
use std::time::Duration;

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

pub use crate::error::IpcError;

/// Canonical Tauri IPC event channel carrying normalized [`crate::dto::CoreEventEnvelopeDto`] payloads.
pub const CORE_EVENT_IPC_CHANNEL: &str = "stratomicon://core-event";

/// Canonical Tauri IPC event channel notifying the frontend of native desktop close requests so
/// pending workspace state can flush cleanly before the window destroys.
pub const WINDOW_CLOSE_REQUESTED_IPC_CHANNEL: &str = "stratomicon://window-close-requested";

#[cfg(not(target_os = "android"))]
const WINDOW_CLOSE_FLUSH_FALLBACK_MS: u64 = 350;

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

/// Intercepts native desktop close requests on the main window so the frontend can flush pending
/// workspace state within a bounded fallback timeout before the window destroys.
fn handle_window_event(window: &tauri::Window, event: &tauri::WindowEvent) {
    #[cfg(not(target_os = "android"))]
    {
        if window.label() != "main" {
            return;
        }
        if let tauri::WindowEvent::CloseRequested { api, .. } = event {
            let state = window.state::<AppState>().inner().clone();
            if state.is_window_close_allowed() {
                return;
            }
            api.prevent_close();
            if !state.try_begin_window_close_flush() {
                return;
            }
            let _ = window.emit(WINDOW_CLOSE_REQUESTED_IPC_CHANNEL, ());
            let window_handle = window.clone();
            tauri::async_runtime::spawn_blocking(move || {
                thread::sleep(Duration::from_millis(WINDOW_CLOSE_FLUSH_FALLBACK_MS));
                if !state.is_window_close_allowed() {
                    state.mark_window_close_allowed();
                    let _ = window_handle.close();
                }
            });
        }
    }
    #[cfg(target_os = "android")]
    {
        let _ = (window, event);
    }
}
