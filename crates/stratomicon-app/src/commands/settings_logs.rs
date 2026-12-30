// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Unified settings store and diagnostic log IPC commands.

use std::collections::BTreeMap;

use serde_json::Value as JsonValue;
use stratomicon_protocol::normalize_json_log_fields;
use tauri::ipc::Response;
use tauri::{AppHandle, State};

use crate::commands::{self, platform_window};
use crate::dto::{
    PluginLogBatchEntryDto, PluginSettingsGetRequestDto, PluginSettingsRemoveRequestDto,
    PluginSettingsSetBatchRequestDto, PluginSettingsSetRequestDto, SettingsGetRequestDto,
    SettingsRemoveRequestDto, SettingsResetScopeRequestDto, SettingsScopeDto,
    SettingsSetBatchRequestDto, SettingsSetRequestDto,
};
use crate::ipc::{AppState, IpcError};
use crate::platform_os;

/// Handles the `clear_logs` IPC command.
#[tauri::command]
pub(crate) async fn clear_logs(state: State<'_, AppState>) -> Result<Response, IpcError> {
    commands::run_blocking_ipc(
        state.inner(),
        "core",
        "Handled clear_logs IPC request.",
        |app_state| app_state.core().clear_logs(),
    )
    .await
}

/// Handles the `get_lock_telemetry` IPC command without locking `CoreApi`.
#[tauri::command]
pub(crate) async fn get_lock_telemetry(state: State<'_, AppState>) -> Result<Response, IpcError> {
    commands::encode_ipc_json(&state.inner().core().lock_telemetry_snapshot())
}

/// Handles the `get_logs` IPC command.
#[tauri::command]
pub(crate) async fn get_logs(state: State<'_, AppState>) -> Result<Response, IpcError> {
    commands::run_blocking_ipc(
        state.inner(),
        "core",
        "Handled get_logs IPC request.",
        |app_state| app_state.core().get_logs(),
    )
    .await
}

/// Handles the `get_settings` IPC command.
#[tauri::command]
pub(crate) async fn get_settings(state: State<'_, AppState>) -> Result<Response, IpcError> {
    commands::run_blocking_ipc(
        state.inner(),
        "core",
        "Handled get_settings IPC request.",
        |app_state| app_state.core().get_settings(),
    )
    .await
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
) -> Result<Response, IpcError> {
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
) -> Result<Response, IpcError> {
    commands::run_blocking_ipc(state.inner(), "plugin", "", move |app_state| {
        app_state.core().plugin_clear_logs(&plugin_id)
    })
    .await
}

/// Handles the `plugin_get_lock_telemetry` IPC command enforcing verified Core origin and `log:read`.
#[tauri::command]
pub(crate) async fn plugin_get_lock_telemetry(
    plugin_id: String,
    state: State<'_, AppState>,
) -> Result<Response, IpcError> {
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
) -> Result<Response, IpcError> {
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
) -> Result<Response, IpcError> {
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
) -> Result<Response, IpcError> {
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
) -> Result<Response, IpcError> {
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
) -> Result<Response, IpcError> {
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
) -> Result<Response, IpcError> {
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
) -> Result<Response, IpcError> {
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
) -> Result<Response, IpcError> {
    commands::run_blocking_ipc(state.inner(), "plugin", "", move |app_state| {
        let directory = app_state.core().plugin_resolve_log_directory(&plugin_id)?;
        platform_os::reveal_directory_in_explorer(&app_handle, &directory)
    })
    .await
}

/// Handles the `plugin_settings_get` IPC command enforcing `settings:read` and ACL isolation.
#[tauri::command]
pub(crate) async fn plugin_settings_get(
    request: PluginSettingsGetRequestDto,
    state: State<'_, AppState>,
) -> Result<Response, IpcError> {
    commands::run_blocking_ipc(
        state.inner(),
        "plugin",
        "Handled plugin_settings_get IPC request.",
        move |app_state| app_state.core().plugin_settings_get(request),
    )
    .await
}

/// Handles the `plugin_settings_remove` IPC command enforcing `settings:write` on writable scopes.
#[tauri::command]
pub(crate) async fn plugin_settings_remove(
    request: PluginSettingsRemoveRequestDto,
    state: State<'_, AppState>,
) -> Result<Response, IpcError> {
    commands::run_blocking_ipc(
        state.inner(),
        "plugin",
        "Handled plugin_settings_remove IPC request.",
        move |app_state| app_state.core().plugin_settings_remove(request),
    )
    .await
}

/// Handles the `plugin_settings_set` IPC command enforcing `settings:write` on writable scopes.
#[tauri::command]
pub(crate) async fn plugin_settings_set(
    request: PluginSettingsSetRequestDto,
    state: State<'_, AppState>,
) -> Result<Response, IpcError> {
    commands::run_blocking_ipc(
        state.inner(),
        "plugin",
        "Handled plugin_settings_set IPC request.",
        move |app_state| app_state.core().plugin_settings_set(request),
    )
    .await
}

/// Handles the `plugin_settings_set_batch` IPC command enforcing `settings:write` on writable scopes.
#[tauri::command]
pub(crate) async fn plugin_settings_set_batch(
    request: PluginSettingsSetBatchRequestDto,
    state: State<'_, AppState>,
) -> Result<Response, IpcError> {
    commands::run_blocking_ipc(
        state.inner(),
        "plugin",
        "Handled plugin_settings_set_batch IPC request.",
        move |app_state| app_state.core().plugin_settings_set_batch(request),
    )
    .await
}

/// Handles the `reset_lock_telemetry` IPC command without locking `CoreApi`.
#[tauri::command]
pub(crate) async fn reset_lock_telemetry(state: State<'_, AppState>) -> Result<Response, IpcError> {
    commands::encode_ipc_json(&state.inner().core().reset_lock_telemetry())
}

/// Handles the `settings_get` IPC command for Host scope and key reads.
#[tauri::command]
pub(crate) async fn settings_get(
    request: SettingsGetRequestDto,
    state: State<'_, AppState>,
) -> Result<Response, IpcError> {
    commands::run_blocking_ipc(
        state.inner(),
        "core",
        "Handled settings_get IPC request.",
        move |app_state| app_state.core().settings_get(request),
    )
    .await
}

/// Handles the `settings_remove` IPC command and reapplies desktop window frame mode when needed.
#[tauri::command]
pub(crate) async fn settings_remove(
    request: SettingsRemoveRequestDto,
    app_handle: AppHandle,
    state: State<'_, AppState>,
) -> Result<Response, IpcError> {
    let is_window_frame = is_window_frame_settings_target(&request.scope, &request.key);
    let response = commands::run_blocking_ipc(
        state.inner(),
        "core",
        "Handled settings_remove IPC request.",
        move |app_state| {
            let snapshot = app_state.core().settings_remove(request)?;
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

/// Handles the `settings_reset_scope` IPC command and reapplies desktop window frame mode when needed.
#[tauri::command]
pub(crate) async fn settings_reset_scope(
    request: SettingsResetScopeRequestDto,
    app_handle: AppHandle,
    state: State<'_, AppState>,
) -> Result<Response, IpcError> {
    let is_window_frame = is_app_global_scope(&request.scope);
    let response = commands::run_blocking_ipc(
        state.inner(),
        "core",
        "Handled settings_reset_scope IPC request.",
        move |app_state| {
            let snapshot = app_state.core().settings_reset_scope(request)?;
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

/// Handles the `settings_set` IPC command and applies desktop window frame updates live.
#[tauri::command]
pub(crate) async fn settings_set(
    request: SettingsSetRequestDto,
    app_handle: AppHandle,
    state: State<'_, AppState>,
) -> Result<Response, IpcError> {
    let is_window_frame = is_window_frame_settings_target(&request.scope, &request.key);
    let response = commands::run_blocking_ipc(
        state.inner(),
        "core",
        "Handled settings_set IPC request.",
        move |app_state| {
            let snapshot = app_state.core().settings_set(request)?;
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

/// Handles the `settings_set_batch` IPC command and applies desktop window frame updates live.
#[tauri::command]
pub(crate) async fn settings_set_batch(
    request: SettingsSetBatchRequestDto,
    app_handle: AppHandle,
    state: State<'_, AppState>,
) -> Result<Response, IpcError> {
    let is_window_frame = is_app_global_scope(&request.scope)
        && request
            .entries
            .iter()
            .any(|entry| entry.key == "window_frame");
    let response = commands::run_blocking_ipc(
        state.inner(),
        "core",
        "Handled settings_set_batch IPC request.",
        move |app_state| {
            let snapshot = app_state.core().settings_set_batch(request)?;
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

/// Returns true when `scope` targets the global `app` domain (`global:app`), matching the trimmed
/// `SettingsScopeDto::into_core` semantics on `scope.kind`.
fn is_app_global_scope(scope: &SettingsScopeDto) -> bool {
    scope.kind.trim() == "global" && scope.name == "app"
}

/// Returns true when `(scope, key)` targets desktop `global:app.window_frame`.
fn is_window_frame_settings_target(scope: &SettingsScopeDto, key: &str) -> bool {
    is_app_global_scope(scope) && key == "window_frame"
}

#[cfg(test)]
mod tests {
    use serde_json::Value as JsonValue;
    use stratomicon_core::RuntimeMode;
    use stratomicon_protocol::{SettingsScopeDto, SettingsSetRequestDto};

    use crate::commands::platform_window;
    use crate::ipc::AppState;

    use super::*;

    #[cfg(not(target_os = "android"))]
    #[test]
    fn padded_global_scope_kind_updates_settings_and_matches_window_frame_target() {
        let state = AppState::new(RuntimeMode::LocalVault);
        for padded_kind in [" global ", "  global\t", "global"] {
            let scope = SettingsScopeDto {
                kind: padded_kind.to_owned(),
                name: "app".to_owned(),
            };
            assert!(
                is_window_frame_settings_target(&scope, "window_frame"),
                "scope.kind `{padded_kind:?}` must match global:app.window_frame"
            );
        }
        assert!(!is_window_frame_settings_target(
            &SettingsScopeDto {
                kind: " plugin ".to_owned(),
                name: "app".to_owned(),
            },
            "window_frame"
        ));

        let padded_scope = SettingsScopeDto {
            kind: " global ".to_owned(),
            name: "app".to_owned(),
        };
        let snapshot = state
            .core()
            .settings_set(SettingsSetRequestDto {
                bucket: "device".to_owned(),
                expected_vault_epoch: None,
                key: "window_frame".to_owned(),
                scope: padded_scope,
                value: JsonValue::String("native".into()),
            })
            .expect("padded scope.kind is accepted by SettingsScopeDto::into_core");
        assert_eq!(
            snapshot.effective_entries.get("window_frame"),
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
            .settings_set(SettingsSetRequestDto {
                bucket: "device".to_owned(),
                expected_vault_epoch: None,
                key: "window_frame".to_owned(),
                scope: SettingsScopeDto {
                    kind: "global".to_owned(),
                    name: "app".to_owned(),
                },
                value: JsonValue::String("custom".into()),
            })
            .expect("set custom frame mode");
        assert_eq!(
            platform_window::configured_window_frame_mode(&state),
            "custom"
        );
        assert_eq!(state.cached_window_frame_mode(), "custom");
    }
}
