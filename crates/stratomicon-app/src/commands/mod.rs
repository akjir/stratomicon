// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Tauri v2 IPC command handlers and audited invoke-handler registration grouped by domain.

pub(crate) mod cache;
pub(crate) mod change_groups;
pub(crate) mod entities;
pub(crate) mod entity_patches;
pub(crate) mod files;
pub(crate) mod history;
pub(crate) mod platform_window;
pub(crate) mod plugins;
pub(crate) mod settings_logs;
pub(crate) mod sync;
pub(crate) mod system_fs;
pub(crate) mod thumbnails;
pub(crate) mod vault;
pub(crate) mod workspace_state;

use std::future::Future;

use serde::Serialize;
use stratomicon_core::{LogLevel, LogSubsystem, PerfTraceSpan};
use stratomicon_protocol::CoreBridge;
use tauri::ipc::{InvokeResponseBody, Response};

use crate::error::IpcError;
use crate::ipc::AppState;

/// Builds the complete audited Tauri v2 IPC invoke handler table.
macro_rules! build_tauri_invoke_handler {
    () => {
        tauri::generate_handler![
            cache::clear_cache,
            cache::get_cache_stats,
            cache::plugin_cache_clear,
            cache::plugin_cache_delete,
            cache::plugin_cache_get,
            cache::plugin_cache_list,
            cache::plugin_cache_put,
            cache::plugin_cache_stats,
            change_groups::begin_change_group,
            change_groups::cancel_change_group,
            change_groups::finish_change_group,
            change_groups::get_change_group,
            entities::copy_folder,
            entities::create_entity,
            entities::create_folder,
            entities::delete_entity,
            entities::delete_folder,
            entities::get_active_schema,
            entities::get_entity,
            entities::get_index_health,
            entities::get_link_graph,
            entities::list_entities,
            entities::list_entities_page,
            entities::list_folders,
            entities::move_entity,
            entities::move_folder,
            entities::plugin_copy_folder,
            entities::plugin_delete_folder,
            entities::plugin_move_folder,
            entities::plugin_rename_folder,
            entities::query_vault,
            entities::rebuild_index,
            entities::rename_folder,
            entities::repair_index,
            entities::save_entity,
            entities::save_raw_nom,
            entities::save_raw_nom_file,
            entities::validate_raw_nom,
            entity_patches::append_block,
            entity_patches::delete_block,
            entity_patches::insert_block_after,
            entity_patches::move_block,
            entity_patches::remove_entity_field,
            entity_patches::set_entity_field,
            entity_patches::update_block,
            files::batch_update_vault_file_tags,
            files::copy_vault_file,
            files::create_binary_vault_file,
            files::create_raw_text_file,
            files::delete_vault_file,
            files::get_sync_rules_for,
            files::get_vault_file_tags,
            files::list_file_handlers,
            files::list_link_handlers,
            files::list_vault_file_tags,
            files::list_vault_files,
            files::list_vault_files_page,
            files::move_vault_file,
            files::open_vault_file,
            files::plugin_batch_update_vault_file_tags,
            files::plugin_copy_vault_file,
            files::plugin_create_binary_vault_file,
            files::plugin_create_raw_text_file,
            files::plugin_delete_vault_file,
            files::plugin_get_sync_rules_for,
            files::plugin_get_vault_file_tags,
            files::plugin_import_vault_file,
            files::plugin_list_vault_file_tags,
            files::plugin_move_vault_file,
            files::plugin_probe_vault_media,
            files::plugin_read_vault_file_base64,
            files::plugin_save_raw_text_file,
            files::plugin_set_vault_file_tags,
            files::probe_vault_media,
            files::read_vault_file_base64,
            files::save_raw_text_file,
            files::set_file_handler,
            files::set_link_handler,
            files::set_vault_file_tags,
            history::get_history_snapshot,
            history::list_document_history,
            history::purge_document_history,
            history::purge_vault_history,
            history::restore_document_version,
            platform_window::get_media_stream_origin,
            platform_window::capture_window_screenshot,
            platform_window::get_platform_capabilities,
            platform_window::media_session_clear,
            platform_window::media_session_update,
            platform_window::open_external_url,
            platform_window::open_file_externally,
            platform_window::open_local_path_in_file_manager,
            platform_window::pick_file,
            platform_window::pick_files,
            platform_window::pick_folder,
            platform_window::read_clipboard_fingerprint,
            platform_window::read_clipboard_snapshot,
            platform_window::reveal_file_in_explorer,
            platform_window::reveal_vault_in_explorer,
            platform_window::save_file,
            platform_window::window_close,
            platform_window::window_get_state,
            platform_window::window_minimize,
            platform_window::window_set_fullscreen,
            platform_window::window_start_dragging,
            platform_window::window_toggle_maximize,
            platform_window::write_clipboard_files,
            platform_window::write_clipboard_image,
            platform_window::write_clipboard_text,
            plugins::invoke_plugin_command,
            plugins::list_plugins,
            plugins::plugin_delete_secret,
            plugins::plugin_get_secret,
            plugins::plugin_has_secret,
            plugins::plugin_secret_storage_status,
            plugins::plugin_set_secret,
            plugins::reload_external_plugins,
            plugins::set_allow_external_plugins,
            plugins::set_global_wasm_enabled,
            plugins::set_plugin_enabled,
            plugins::set_plugin_host_permissions,
            plugins::set_plugin_wasm_approval,
            settings_logs::clear_logs,
            settings_logs::get_lock_telemetry,
            settings_logs::get_logs,
            settings_logs::get_settings,
            settings_logs::log_event,
            settings_logs::plugin_clear_logs,
            settings_logs::plugin_get_lock_telemetry,
            settings_logs::plugin_get_logs,
            settings_logs::plugin_get_logs_since,
            settings_logs::plugin_list_log_files,
            settings_logs::plugin_log_batch,
            settings_logs::plugin_log_event,
            settings_logs::plugin_read_log_file,
            settings_logs::plugin_reset_lock_telemetry,
            settings_logs::plugin_reveal_logs_directory,
            settings_logs::plugin_settings_get,
            settings_logs::plugin_settings_remove,
            settings_logs::plugin_settings_set,
            settings_logs::plugin_settings_set_batch,
            settings_logs::reset_lock_telemetry,
            settings_logs::settings_get,
            settings_logs::settings_remove,
            settings_logs::settings_reset_scope,
            settings_logs::settings_set,
            settings_logs::settings_set_batch,
            sync::configure_webdav_sync,
            sync::get_sync_conflict,
            sync::get_sync_status,
            sync::get_webdav_sync_config,
            sync::list_sync_conflicts,
            sync::resolve_sync_conflict,
            sync::test_webdav_connection,
            sync::trigger_sync,
            system_fs::plugin_resolve_system_file_open,
            system_fs::plugin_system_fs_cancel_job,
            system_fs::plugin_system_fs_compress_entries,
            system_fs::plugin_system_fs_copy_entries,
            system_fs::plugin_system_fs_create_directory,
            system_fs::plugin_system_fs_create_file,
            system_fs::plugin_system_fs_create_symlink,
            system_fs::plugin_system_fs_delete_permanently,
            system_fs::plugin_system_fs_eject_device,
            system_fs::plugin_system_fs_empty_trash,
            system_fs::plugin_system_fs_extract_archive,
            system_fs::plugin_system_fs_get_capabilities,
            system_fs::plugin_system_fs_get_disk_space,
            system_fs::plugin_system_fs_list_devices,
            system_fs::plugin_system_fs_list_directory,
            system_fs::plugin_system_fs_list_open_with_apps,
            system_fs::plugin_system_fs_list_places,
            system_fs::plugin_system_fs_list_recents,
            system_fs::plugin_system_fs_list_trash,
            system_fs::plugin_system_fs_measure_directory_size,
            system_fs::plugin_system_fs_mount_device,
            system_fs::plugin_system_fs_move_entries,
            system_fs::plugin_system_fs_open_terminal,
            system_fs::plugin_system_fs_open_with_app,
            system_fs::plugin_system_fs_rename_entry,
            system_fs::plugin_system_fs_restore_trash_entries,
            system_fs::plugin_system_fs_search_directory,
            system_fs::plugin_system_fs_set_default_app,
            system_fs::plugin_system_fs_set_executable,
            system_fs::plugin_system_fs_set_permissions,
            system_fs::plugin_system_fs_stat_path,
            system_fs::plugin_system_fs_trash_entries,
            system_fs::plugin_system_fs_unmount_device,
            system_fs::plugin_system_fs_unwatch_devices,
            system_fs::plugin_system_fs_unwatch_directory,
            system_fs::plugin_system_fs_watch_devices,
            system_fs::plugin_system_fs_watch_directory,
            system_fs::probe_system_file_grant_media,
            system_fs::read_system_file_grant_base64,
            system_fs::read_system_file_grant_companion_subtitle,
            system_fs::revoke_system_file_grant,
            system_fs::step_system_file_grant_sibling,
            thumbnails::clear_thumbnail_cache,
            thumbnails::get_thumbnail_cache_stats,
            thumbnails::get_vault_thumbnail,
            thumbnails::inspect_vault_file_preview,
            thumbnails::plugin_get_system_thumbnail,
            thumbnails::plugin_get_vault_thumbnail,
            thumbnails::plugin_inspect_system_file_preview,
            thumbnails::plugin_inspect_vault_file_preview,
            thumbnails::plugin_resolve_system_thumbnail_token,
            vault::close_vault,
            vault::create_vault,
            vault::get_runtime_status,
            vault::get_server_status,
            vault::get_vault_snapshot,
            vault::list_vaults,
            vault::move_vault,
            vault::open_vault,
            vault::remove_vault_from_list,
            vault::rename_vault,
            vault::set_vault_path,
            vault::start_server,
            vault::stop_server,
            vault::trim_memory,
            workspace_state::clear_workspace_state,
            workspace_state::get_workspace_state,
            workspace_state::plugin_clear_workspace_state,
            workspace_state::plugin_get_workspace_state,
            workspace_state::plugin_save_workspace_state,
            workspace_state::save_shell_workspace_state,
            workspace_state::save_workspace_state_batch,
        ]
    };
}

/// Registers all audited Tauri v2 IPC command handlers on the application builder.
pub(crate) fn register_ipc_handlers(
    builder: tauri::Builder<tauri::Wry>,
) -> tauri::Builder<tauri::Wry> {
    builder.invoke_handler(build_tauri_invoke_handler!())
}

/// Serializes `value` into a pre-encoded Tauri JSON IPC [`Response`].
///
/// Running `serde_json::to_string` inside the blocking worker keeps serialization off the async
/// executor and lets all commands share one concrete [`Response`] return type.
///
/// # Errors
///
/// Returns [`IpcError::StateUnavailable`] if serialization fails.
pub(crate) fn encode_ipc_json<T: Serialize>(value: &T) -> Result<Response, IpcError> {
    encode_ipc_json_with_len(value).map(|(response, _)| response)
}

/// Serializes `value` into a pre-encoded Tauri JSON IPC [`Response`] along with its UTF-8 byte length.
fn encode_ipc_json_with_len<T: Serialize>(value: &T) -> Result<(Response, usize), IpcError> {
    let json = serde_json::to_string(value).map_err(|_| IpcError::StateUnavailable)?;
    let byte_len = json.len();
    Ok((Response::new(InvokeResponseBody::Json(json)), byte_len))
}

/// Extracts a concise command label from a handler trace description string.
fn extract_ipc_command_label(raw_label: &'static str) -> &'static str {
    let trimmed = raw_label.trim();
    let without_prefix = trimmed.strip_prefix("Handled ").unwrap_or(trimmed);
    let without_suffix = without_prefix
        .strip_suffix(" IPC request.")
        .or_else(|| without_prefix.strip_suffix(" IPC request"))
        .unwrap_or(without_prefix)
        .trim();
    if without_suffix.is_empty() {
        "ipc"
    } else {
        without_suffix
    }
}

/// Runs a blocking IPC closure on Tauri's worker pool, serializing its result to JSON, recording
/// gated `Trace` `ipc.command` latency telemetry, and sharing one non-generic Tokio task vtable.
pub(crate) fn run_blocking_ipc<T, E, F>(
    state: &AppState,
    subsystem: &'static str,
    debug_message: &'static str,
    operation: F,
) -> impl Future<Output = Result<Response, IpcError>> + Send + 'static
where
    T: Serialize,
    E: Into<IpcError>,
    F: FnOnce(AppState) -> Result<T, E> + Send + 'static,
{
    let app_state = state.clone();
    run_blocking_ipc_for_state_with_error(
        state,
        IpcError::StateUnavailable,
        subsystem,
        debug_message,
        move || operation(app_state).map_err(Into::into),
    )
}

/// Runs a blocking IPC closure on Tauri's worker pool with a custom worker-join [`IpcError`],
/// gated `Trace` `ipc.command` latency telemetry, and diagnostic logging on task panics.
pub(crate) fn run_blocking_ipc_for_state_with_error<T, E, F>(
    state: &AppState,
    join_error: IpcError,
    subsystem: &'static str,
    debug_message: &'static str,
    operation: F,
) -> impl Future<Output = Result<Response, IpcError>> + Send + 'static
where
    T: Serialize,
    E: Into<IpcError>,
    F: FnOnce() -> Result<T, E> + Send + 'static,
{
    let trace_bridge = state.core().clone();
    let trace_span = PerfTraceSpan::start_if(trace_bridge.should_log_core(LogLevel::Trace));
    let command_label = extract_ipc_command_label(debug_message);
    let task: Box<dyn FnOnce() -> Result<Response, IpcError> + Send + 'static> =
        Box::new(move || {
            let outcome = operation()
                .map_err(Into::into)
                .and_then(|value| encode_ipc_json_with_len(&value));
            if trace_span.is_active() {
                let (status, bytes) = match &outcome {
                    Ok((_, byte_len)) => ("ok", *byte_len),
                    Err(error) => (error.code(), 0),
                };
                trace_span.finish_with(|duration_us, duration_ms| {
                    let _ = trace_bridge.log_event_lazy(
                        LogLevel::Trace,
                        LogSubsystem::Transport,
                        "ipc.command",
                        None,
                        |fields| {
                            fields.insert("bytes".to_owned(), bytes.to_string());
                            fields.insert("command".to_owned(), command_label.to_owned());
                            fields.insert("duration_ms".to_owned(), duration_ms);
                            fields.insert("duration_us".to_owned(), duration_us.to_string());
                            fields.insert("status".to_owned(), status.to_owned());
                            fields.insert("subsystem".to_owned(), subsystem.to_owned());
                        },
                    );
                });
            }
            outcome.map(|(response, _)| response)
        });
    spawn_blocking_ipc(task, join_error, subsystem, Some(state.core().clone()))
}

/// Runs a blocking IPC closure on Tauri's worker pool with a custom worker-join [`IpcError`],
/// sharing one non-generic Tokio blocking task vtable across all commands.
pub(crate) fn run_blocking_ipc_with_error<T, E, F>(
    join_error: IpcError,
    subsystem: &'static str,
    _debug_message: &'static str,
    operation: F,
) -> impl Future<Output = Result<Response, IpcError>> + Send + 'static
where
    T: Serialize,
    E: Into<IpcError>,
    F: FnOnce() -> Result<T, E> + Send + 'static,
{
    let task: Box<dyn FnOnce() -> Result<Response, IpcError> + Send + 'static> =
        Box::new(move || {
            let value = operation().map_err(Into::into)?;
            encode_ipc_json(&value)
        });
    spawn_blocking_ipc(task, join_error, subsystem, None)
}

/// Spawns a fire-and-forget blocking task through one shared non-generic Tokio blocking vtable.
#[cfg(not(target_os = "android"))]
pub(crate) fn spawn_blocking_detached(task: Box<dyn FnOnce() + Send + 'static>) {
    drop(tauri::async_runtime::spawn_blocking(task));
}

/// Executes a type-erased blocking IPC closure on Tauri's worker pool, recording `ipc.task_panicked`
/// when the blocking task panics or cancels.
async fn spawn_blocking_ipc(
    task: Box<dyn FnOnce() -> Result<Response, IpcError> + Send + 'static>,
    join_error: IpcError,
    subsystem: &'static str,
    log_bridge: Option<CoreBridge>,
) -> Result<Response, IpcError> {
    match tauri::async_runtime::spawn_blocking(task).await {
        Ok(inner) => inner,
        Err(join_failure) => {
            if let Some(bridge) = log_bridge.as_ref() {
                let cancelled = join_failure
                    .to_string()
                    .to_ascii_lowercase()
                    .contains("cancel");
                let _ = bridge.log_event_lazy(
                    LogLevel::Error,
                    LogSubsystem::Transport,
                    "ipc.task_panicked",
                    None,
                    |fields| {
                        fields.insert("cancelled".to_owned(), cancelled.to_string());
                        fields.insert("subsystem".to_owned(), subsystem.to_owned());
                    },
                );
            }
            Err(join_error)
        }
    }
}

#[cfg(test)]
mod tests {
    use serde::Serialize;
    use stratomicon_core::RuntimeMode;
    use tauri::ipc::{InvokeResponseBody, IpcResponse};

    use super::*;

    #[derive(Serialize)]
    #[serde(rename_all = "camelCase")]
    struct SamplePayload {
        entity_count: usize,
        ready: bool,
    }

    #[test]
    fn encode_ipc_json_preserves_unit_null_and_camel_case_struct_wire_format() {
        let unit_response = encode_ipc_json(&()).expect("unit must serialize");
        match unit_response.body().expect("unit body") {
            InvokeResponseBody::Json(json) => assert_eq!(json, "null"),
            InvokeResponseBody::Raw(_) => assert_eq!("raw", "json"),
        }

        let payload = SamplePayload {
            entity_count: 42,
            ready: true,
        };
        let dto_response = encode_ipc_json(&payload).expect("dto must serialize");
        match dto_response.body().expect("dto body") {
            InvokeResponseBody::Json(json) => {
                assert_eq!(json, r#"{"entityCount":42,"ready":true}"#);
            }
            InvokeResponseBody::Raw(_) => assert_eq!("raw", "json"),
        }
    }

    #[test]
    fn run_blocking_ipc_returns_json_response_and_propagates_errors() {
        tauri::async_runtime::block_on(async {
            let state = AppState::new(RuntimeMode::LocalVault);
            let ok_response = run_blocking_ipc(&state, "core", "", |_app_state| {
                Ok::<_, IpcError>(SamplePayload {
                    entity_count: 7,
                    ready: true,
                })
            })
            .await
            .expect("ok blocking ipc");
            match ok_response.body().expect("ok body") {
                InvokeResponseBody::Json(json) => {
                    assert_eq!(json, r#"{"entityCount":7,"ready":true}"#);
                }
                InvokeResponseBody::Raw(_) => assert_eq!("raw", "json"),
            }

            let err =
                run_blocking_ipc_with_error(IpcError::ExternalOpenFailed, "transport", "", || {
                    Err::<(), IpcError>(IpcError::ClipboardWriteFailed)
                })
                .await
                .err()
                .expect("error must propagate");
            assert!(matches!(err, IpcError::ClipboardWriteFailed));
        });
    }

    #[test]
    fn run_blocking_ipc_logs_error_event_when_worker_task_panics() {
        use std::panic;

        use serde_json::Value as JsonValue;
        use stratomicon_protocol::{SettingsScopeDto, SettingsSetRequestDto};

        tauri::async_runtime::block_on(async {
            let state = AppState::new(RuntimeMode::LocalVault);
            let logging_scope = SettingsScopeDto {
                kind: "global".to_owned(),
                name: "logging".to_owned(),
            };
            let _ = state
                .core()
                .settings_set(SettingsSetRequestDto {
                    bucket: "device".to_owned(),
                    expected_vault_epoch: None,
                    key: "enabled".to_owned(),
                    scope: logging_scope.clone(),
                    value: JsonValue::Bool(true),
                })
                .expect("enable logging");
            let _ = state
                .core()
                .settings_set(SettingsSetRequestDto {
                    bucket: "device".to_owned(),
                    expected_vault_epoch: None,
                    key: "level".to_owned(),
                    scope: logging_scope,
                    value: JsonValue::String("error".to_owned()),
                })
                .expect("set error log level");

            let outcome =
                run_blocking_ipc(&state, "vault", "", |_app_state| -> Result<(), IpcError> {
                    panic::resume_unwind(Box::new("simulated blocking ipc panic"));
                })
                .await;
            assert!(matches!(outcome, Err(IpcError::StateUnavailable)));

            let logs = state.core().get_logs().expect("read logs");
            assert!(
                logs.lines.iter().any(|line| {
                    line.event.as_deref() == Some("ipc.task_panicked")
                        && line.level == Some("error")
                        && line.fields.get("subsystem").map(String::as_str) == Some("vault")
                }),
                "panicked blocking IPC task must record error ipc.task_panicked: {:?}",
                logs.lines
            );
        });
    }

    #[test]
    fn run_blocking_ipc_records_ipc_command_trace_latency_when_trace_enabled() {
        use serde_json::Value as JsonValue;
        use stratomicon_protocol::{SettingsScopeDto, SettingsSetRequestDto};

        tauri::async_runtime::block_on(async {
            let state = AppState::new(RuntimeMode::LocalVault);
            let logging_scope = SettingsScopeDto {
                kind: "global".to_owned(),
                name: "logging".to_owned(),
            };
            let _ = state
                .core()
                .settings_set(SettingsSetRequestDto {
                    bucket: "device".to_owned(),
                    expected_vault_epoch: None,
                    key: "enabled".to_owned(),
                    scope: logging_scope.clone(),
                    value: JsonValue::Bool(true),
                })
                .expect("enable logging");
            let _ = state
                .core()
                .settings_set(SettingsSetRequestDto {
                    bucket: "device".to_owned(),
                    expected_vault_epoch: None,
                    key: "level".to_owned(),
                    scope: logging_scope,
                    value: JsonValue::String("trace".to_owned()),
                })
                .expect("set trace level");

            let _ = run_blocking_ipc(
                &state,
                "core",
                "Handled get_settings IPC request.",
                |_app_state| {
                    Ok::<_, IpcError>(SamplePayload {
                        entity_count: 9,
                        ready: true,
                    })
                },
            )
            .await
            .expect("ipc succeeds");

            let logs = state.core().get_logs().expect("read logs");
            assert!(
                logs.lines.iter().any(|line| {
                    line.event.as_deref() == Some("ipc.command")
                        && line.level == Some("trace")
                        && line.fields.get("command").map(String::as_str) == Some("get_settings")
                        && line.fields.get("subsystem").map(String::as_str) == Some("core")
                        && line.fields.get("status").map(String::as_str) == Some("ok")
                        && line.fields.contains_key("bytes")
                        && line.fields.contains_key("duration_ms")
                        && line.fields.contains_key("duration_us")
                }),
                "expected ipc.command trace telemetry entry: {:?}",
                logs.lines
            );
        });
    }
}
