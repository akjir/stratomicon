// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Configuration and diagnostic log IPC commands.

use std::collections::BTreeMap;

use serde_json::Value as JsonValue;
use stratomicon_protocol::normalize_json_log_fields;
use tauri::{AppHandle, State};

use crate::commands::{self, platform_window};
use crate::dto::{
    ConfigScopeDto, ConfigSnapshotDto, LockTelemetrySnapshotDto, LogBatchRecordResponseDto,
    LogDeltaSnapshotDto, LogFileContentDto, LogFileSummaryDto, LogRecordResponseDto,
    LogSnapshotDto, PluginLogBatchEntryDto,
};
use crate::ipc::{AppState, IpcError};
use crate::platform_os;

/// Handles the `clear_logs` IPC command.
#[tauri::command]
pub(crate) async fn clear_logs(state: State<'_, AppState>) -> Result<LogSnapshotDto, IpcError> {
    commands::run_blocking_ipc(
        state.inner(),
        "core",
        "Handled clear_logs IPC request.",
        |app_state| app_state.core().clear_logs(),
    )
    .await
}

/// Handles the `get_config` IPC command.
#[tauri::command]
pub(crate) async fn get_config(state: State<'_, AppState>) -> Result<ConfigSnapshotDto, IpcError> {
    commands::run_blocking_ipc(
        state.inner(),
        "core",
        "Handled get_config IPC request.",
        |app_state| app_state.core().get_config(),
    )
    .await
}

/// Handles the `get_lock_telemetry` IPC command without locking `CoreApi`.
#[tauri::command]
pub(crate) async fn get_lock_telemetry(
    state: State<'_, AppState>,
) -> Result<LockTelemetrySnapshotDto, IpcError> {
    Ok(state.inner().core().lock_telemetry_snapshot())
}

/// Handles the `get_logs` IPC command.
#[tauri::command]
pub(crate) async fn get_logs(state: State<'_, AppState>) -> Result<LogSnapshotDto, IpcError> {
    commands::run_blocking_ipc(
        state.inner(),
        "core",
        "Handled get_logs IPC request.",
        |app_state| app_state.core().get_logs(),
    )
    .await
}

/// Handles the `reset_lock_telemetry` IPC command without locking `CoreApi`.
#[tauri::command]
pub(crate) async fn reset_lock_telemetry(
    state: State<'_, AppState>,
) -> Result<LockTelemetrySnapshotDto, IpcError> {
    Ok(state.inner().core().reset_lock_telemetry())
}

/// Handles the `log_event` IPC command for shell and UI diagnostic events.
#[tauri::command]
pub(crate) async fn log_event(
    level: String,
    subsystem: String,
    event: String,
    fields: Option<BTreeMap<String, JsonValue>>,
    message: Option<String>,
    state: State<'_, AppState>,
) -> Result<LogRecordResponseDto, IpcError> {
    let resolved_fields = normalize_json_log_fields(fields.as_ref());
    commands::run_blocking_ipc(state.inner(), "core", "", move |app_state| {
        app_state.core().log_event(
            &level,
            &subsystem,
            &event,
            &resolved_fields,
            message.as_deref(),
        )
    })
    .await
}

/// Handles the `plugin_clear_logs` IPC command enforcing verified Core origin and `log:manage`.
#[tauri::command]
pub(crate) async fn plugin_clear_logs(
    plugin_id: String,
    state: State<'_, AppState>,
) -> Result<LogSnapshotDto, IpcError> {
    commands::run_blocking_ipc(state.inner(), "plugin", "", move |app_state| {
        app_state.core().plugin_clear_logs(&plugin_id)
    })
    .await
}

/// Handles the `plugin_get_config` IPC command enforcing `config:read`.
#[tauri::command]
pub(crate) async fn plugin_get_config(
    plugin_id: String,
    scope: ConfigScopeDto,
    key: Option<String>,
    state: State<'_, AppState>,
) -> Result<JsonValue, IpcError> {
    commands::run_blocking_ipc(
        state.inner(),
        "plugin",
        "Handled plugin_get_config IPC request.",
        move |app_state| {
            app_state
                .core()
                .plugin_get_config(&plugin_id, scope, key.as_deref())
        },
    )
    .await
}

/// Handles the `plugin_get_lock_telemetry` IPC command enforcing verified Core origin and `log:read`.
#[tauri::command]
pub(crate) async fn plugin_get_lock_telemetry(
    plugin_id: String,
    state: State<'_, AppState>,
) -> Result<LockTelemetrySnapshotDto, IpcError> {
    commands::run_blocking_ipc(state.inner(), "plugin", "", move |app_state| {
        app_state.core().plugin_get_lock_telemetry(&plugin_id)
    })
    .await
}

/// Handles the `plugin_get_logs` IPC command enforcing verified Core origin and `log:read`.
#[tauri::command]
pub(crate) async fn plugin_get_logs(
    plugin_id: String,
    state: State<'_, AppState>,
) -> Result<LogSnapshotDto, IpcError> {
    commands::run_blocking_ipc(state.inner(), "plugin", "", move |app_state| {
        app_state.core().plugin_get_logs(&plugin_id)
    })
    .await
}

/// Handles the `plugin_get_logs_since` IPC command enforcing verified Core origin and `log:read`.
#[tauri::command]
pub(crate) async fn plugin_get_logs_since(
    plugin_id: String,
    after_seq: u64,
    state: State<'_, AppState>,
) -> Result<LogDeltaSnapshotDto, IpcError> {
    commands::run_blocking_ipc(state.inner(), "plugin", "", move |app_state| {
        app_state
            .core()
            .plugin_get_logs_since(&plugin_id, after_seq)
    })
    .await
}

/// Handles the `plugin_list_log_files` IPC command enforcing verified Core origin and `log:read`.
#[tauri::command]
pub(crate) async fn plugin_list_log_files(
    plugin_id: String,
    state: State<'_, AppState>,
) -> Result<Vec<LogFileSummaryDto>, IpcError> {
    commands::run_blocking_ipc(state.inner(), "plugin", "", move |app_state| {
        app_state.core().plugin_list_log_files(&plugin_id)
    })
    .await
}

/// Handles the `plugin_log_batch` IPC command attributing entries strictly to `plugin_id`.
#[tauri::command]
pub(crate) async fn plugin_log_batch(
    plugin_id: String,
    entries: Vec<PluginLogBatchEntryDto>,
    state: State<'_, AppState>,
) -> Result<LogBatchRecordResponseDto, IpcError> {
    commands::run_blocking_ipc(state.inner(), "plugin", "", move |app_state| {
        app_state.core().plugin_log_batch(&plugin_id, &entries)
    })
    .await
}

/// Handles the `plugin_log_event` IPC command attributing entries strictly to `plugin_id`.
#[tauri::command]
pub(crate) async fn plugin_log_event(
    plugin_id: String,
    level: String,
    event: String,
    fields: Option<BTreeMap<String, JsonValue>>,
    message: Option<String>,
    state: State<'_, AppState>,
) -> Result<LogRecordResponseDto, IpcError> {
    let resolved_fields = normalize_json_log_fields(fields.as_ref());
    commands::run_blocking_ipc(state.inner(), "plugin", "", move |app_state| {
        app_state.core().plugin_log_event(
            &plugin_id,
            &level,
            &event,
            &resolved_fields,
            message.as_deref(),
        )
    })
    .await
}

/// Handles the `plugin_read_log_file` IPC command enforcing verified Core origin and `log:read`.
#[tauri::command]
pub(crate) async fn plugin_read_log_file(
    plugin_id: String,
    file_name: String,
    state: State<'_, AppState>,
) -> Result<LogFileContentDto, IpcError> {
    commands::run_blocking_ipc(state.inner(), "plugin", "", move |app_state| {
        app_state
            .core()
            .plugin_read_log_file(&plugin_id, &file_name)
    })
    .await
}

/// Handles the `plugin_reset_lock_telemetry` IPC command enforcing verified Core origin and `log:manage`.
#[tauri::command]
pub(crate) async fn plugin_reset_lock_telemetry(
    plugin_id: String,
    state: State<'_, AppState>,
) -> Result<LockTelemetrySnapshotDto, IpcError> {
    commands::run_blocking_ipc(state.inner(), "plugin", "", move |app_state| {
        app_state.core().plugin_reset_lock_telemetry(&plugin_id)
    })
    .await
}

/// Handles the `plugin_reveal_logs_directory` IPC command opening the local logs directory on desktop.
#[tauri::command]
pub(crate) async fn plugin_reveal_logs_directory(
    plugin_id: String,
    app_handle: AppHandle,
    state: State<'_, AppState>,
) -> Result<(), IpcError> {
    commands::run_blocking_ipc(state.inner(), "plugin", "", move |app_state| {
        let directory = app_state.core().plugin_resolve_log_directory(&plugin_id)?;
        platform_os::reveal_directory_in_explorer(&app_handle, &directory)
    })
    .await
}

/// Handles the `plugin_remove_config_option` IPC command enforcing `config:write` on writable scope.
#[tauri::command]
pub(crate) async fn plugin_remove_config_option(
    plugin_id: String,
    scope: Option<ConfigScopeDto>,
    key: String,
    state: State<'_, AppState>,
) -> Result<JsonValue, IpcError> {
    commands::run_blocking_ipc(
        state.inner(),
        "plugin",
        "Handled plugin_remove_config_option IPC request.",
        move |app_state| {
            app_state
                .core()
                .plugin_remove_config_option(&plugin_id, scope, &key)
        },
    )
    .await
}

/// Handles the `plugin_set_config_option` IPC command enforcing `config:write` on writable scope.
#[tauri::command]
pub(crate) async fn plugin_set_config_option(
    plugin_id: String,
    scope: Option<ConfigScopeDto>,
    key: String,
    value: JsonValue,
    state: State<'_, AppState>,
) -> Result<JsonValue, IpcError> {
    commands::run_blocking_ipc(
        state.inner(),
        "plugin",
        "Handled plugin_set_config_option IPC request.",
        move |app_state| {
            app_state
                .core()
                .plugin_set_config_option(&plugin_id, scope, &key, &value)
        },
    )
    .await
}

/// Handles the `remove_config_option` IPC command and reapplies window frame mode when needed.
#[tauri::command]
pub(crate) async fn remove_config_option(
    scope: ConfigScopeDto,
    key: String,
    app_handle: AppHandle,
    state: State<'_, AppState>,
) -> Result<ConfigSnapshotDto, IpcError> {
    let is_window_frame = is_window_frame_config_target(&scope, &key);
    let response = commands::run_blocking_ipc(
        state.inner(),
        "core",
        "Handled remove_config_option IPC request.",
        move |app_state| {
            let snapshot = app_state.core().remove_config_option(scope, &key)?;
            if is_window_frame {
                let _ = platform_window::configured_window_frame_mode(&app_state);
            }
            Ok::<_, IpcError>(snapshot)
        },
    )
    .await?;
    if is_window_frame {
        platform_window::apply_window_frame_mode(
            &app_handle,
            state.inner().cached_window_frame_mode(),
        );
    }
    Ok(response)
}

/// Handles the `save_raw_config_nom` IPC command and applies desktop window frame updates live.
#[tauri::command]
pub(crate) async fn save_raw_config_nom(
    raw_source: String,
    app_handle: AppHandle,
    state: State<'_, AppState>,
) -> Result<ConfigSnapshotDto, IpcError> {
    let response = commands::run_blocking_ipc(
        state.inner(),
        "core",
        "Handled save_raw_config_nom IPC request.",
        move |app_state| {
            let snapshot = app_state.core().save_raw_config_nom(&raw_source)?;
            let _ = platform_window::configured_window_frame_mode(&app_state);
            Ok::<_, IpcError>(snapshot)
        },
    )
    .await?;
    platform_window::apply_window_frame_mode(&app_handle, state.inner().cached_window_frame_mode());
    Ok(response)
}

/// Handles the `set_config_option` IPC command and applies desktop window frame updates live.
#[tauri::command]
pub(crate) async fn set_config_option(
    scope: ConfigScopeDto,
    key: String,
    value: JsonValue,
    app_handle: AppHandle,
    state: State<'_, AppState>,
) -> Result<ConfigSnapshotDto, IpcError> {
    let is_window_frame = is_window_frame_config_target(&scope, &key);
    let response = commands::run_blocking_ipc(
        state.inner(),
        "core",
        "Handled set_config_option IPC request.",
        move |app_state| {
            let snapshot = app_state.core().set_config_option(scope, &key, &value)?;
            if is_window_frame {
                let _ = platform_window::configured_window_frame_mode(&app_state);
            }
            Ok::<_, IpcError>(snapshot)
        },
    )
    .await?;
    if is_window_frame {
        platform_window::apply_window_frame_mode(
            &app_handle,
            state.inner().cached_window_frame_mode(),
        );
    }
    Ok(response)
}

/// Returns true when `(scope, key)` targets desktop `app.window_frame`, matching the trimmed
/// `ConfigScope::try_from` semantics on `scope.kind`.
fn is_window_frame_config_target(scope: &ConfigScopeDto, key: &str) -> bool {
    matches!(scope.kind.trim(), "module" | "section")
        && scope.name == "app"
        && key == "window_frame"
}

#[cfg(test)]
mod tests {
    use serde_json::Value as JsonValue;
    use stratomicon_core::RuntimeMode;
    use stratomicon_protocol::ConfigScopeDto;

    use crate::commands::platform_window;
    use crate::ipc::AppState;

    use super::*;

    #[cfg(not(target_os = "android"))]
    #[test]
    fn padded_module_scope_kind_updates_config_and_must_match_window_frame_target() {
        let state = AppState::new(RuntimeMode::LocalVault);
        for padded_kind in [" module ", "  section\t", "module", "section"] {
            let scope = ConfigScopeDto {
                kind: padded_kind.to_owned(),
                name: "app".to_owned(),
                tier: None,
            };
            assert!(
                is_window_frame_config_target(&scope, "window_frame"),
                "scope.kind `{padded_kind:?}` must match app.window_frame"
            );
        }
        assert!(!is_window_frame_config_target(
            &ConfigScopeDto {
                kind: " plugin ".to_owned(),
                name: "app".to_owned(),
                tier: None,
            },
            "window_frame"
        ));

        let padded_scope = ConfigScopeDto {
            kind: " module ".to_owned(),
            name: "app".to_owned(),
            tier: None,
        };
        let snapshot = state
            .core()
            .set_config_option(
                padded_scope,
                "window_frame",
                &JsonValue::String("native".into()),
            )
            .expect("padded scope.kind is accepted by ConfigScope::try_from");
        assert_eq!(
            snapshot
                .modules
                .get("app")
                .and_then(|section| section.get("window_frame")),
            Some(&JsonValue::String("native".into()))
        );
        assert_eq!(
            platform_window::configured_window_frame_mode(&state),
            "native"
        );
        assert_eq!(state.cached_window_frame_mode(), "native");

        // Concurrent later update to "custom" commits after "native": reading cached_window_frame_mode()
        // post-await always observes the latest committed value ("custom") instead of stale "native".
        let _ = state
            .core()
            .set_config_option(
                ConfigScopeDto {
                    kind: "section".to_owned(),
                    name: "app".to_owned(),
                    tier: None,
                },
                "window_frame",
                &JsonValue::String("custom".into()),
            )
            .expect("set custom frame mode");
        assert_eq!(
            platform_window::configured_window_frame_mode(&state),
            "custom"
        );
        assert_eq!(state.cached_window_frame_mode(), "custom");
    }
}
