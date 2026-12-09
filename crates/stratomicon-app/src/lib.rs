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

use stratomicon_core::RuntimeMode;
use tauri::Manager;

use crate::ipc::AppState;
use crate::protocol::{build_plugin_protocol_http_response, PLUGIN_PROTOCOL_SCHEME};

pub use crate::error::IpcError;

/// Canonical Tauri IPC event channel carrying normalized [`crate::dto::CoreEventEnvelopeDto`] payloads.
pub const CORE_EVENT_IPC_CHANNEL: &str = "stratomicon://core-event";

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
                let state = context.app_handle().state::<AppState>().inner().clone();
                let uri_path = request.uri().path().to_owned();
                let origin_header = request
                    .headers()
                    .get("origin")
                    .and_then(|value| value.to_str().ok())
                    .map(str::to_owned);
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
