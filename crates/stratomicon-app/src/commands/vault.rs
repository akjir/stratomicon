// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Vault lifecycle, registry, runtime status, and embedded server IPC commands.

use stratomicon_core::CoreError;
use tauri::State;

use crate::commands;
use crate::dto::{
    MemoryTrimReportDto, RuntimeStatusDto, ServerStatusDto, VaultMutationResultDto,
    VaultRegistrySnapshotDto, VaultSnapshotDto,
};
use crate::ipc::{AppState, IpcError};

/// Handles the `close_vault` IPC command, cleanly unloading the active vault and external plugins.
#[tauri::command]
pub(crate) async fn close_vault(state: State<'_, AppState>) -> Result<RuntimeStatusDto, IpcError> {
    let app_state = state.inner().clone();
    let response = tauri::async_runtime::spawn_blocking(move || app_state.close_vault())
        .await
        .map_err(|_| IpcError::StateUnavailable)??;
    commands::log_debug("vault", "Handled close_vault IPC request.");
    Ok(response)
}

/// Handles the `create_vault` IPC command.
#[tauri::command]
pub(crate) async fn create_vault(
    parent_path: String,
    vault_name: String,
    seed_if_empty: Option<bool>,
    state: State<'_, AppState>,
) -> Result<VaultMutationResultDto, IpcError> {
    let app_state = state.inner().clone();
    let response = tauri::async_runtime::spawn_blocking(move || {
        app_state
            .core()
            .create_vault(&parent_path, &vault_name, seed_if_empty.unwrap_or(false))
            .map_err(IpcError::from)
    })
    .await
    .map_err(|_| IpcError::StateUnavailable)??;
    commands::log_debug("vault", "Handled create_vault IPC request.");
    Ok(response)
}

/// Handles the `get_runtime_status` IPC command.
#[tauri::command]
pub(crate) async fn get_runtime_status(
    state: State<'_, AppState>,
) -> Result<RuntimeStatusDto, IpcError> {
    let app_state = state.inner().clone();
    let response = tauri::async_runtime::spawn_blocking(move || {
        app_state
            .core()
            .get_runtime_status()
            .map_err(IpcError::from)
    })
    .await
    .map_err(|_| IpcError::StateUnavailable)??;
    commands::log_debug("transport", "Handled get_runtime_status IPC request.");
    Ok(response)
}

/// Handles the `get_server_status` IPC command.
#[tauri::command]
pub(crate) async fn get_server_status(
    state: State<'_, AppState>,
) -> Result<ServerStatusDto, IpcError> {
    let app_state = state.inner().clone();
    let response = tauri::async_runtime::spawn_blocking(move || app_state.get_server_status())
        .await
        .map_err(|_| IpcError::StateUnavailable)??;
    commands::log_debug("transport", "Handled get_server_status IPC request.");
    Ok(response)
}

/// Handles the `list_vaults` IPC command.
#[tauri::command]
pub(crate) async fn list_vaults(
    state: State<'_, AppState>,
) -> Result<VaultRegistrySnapshotDto, IpcError> {
    let app_state = state.inner().clone();
    let response = tauri::async_runtime::spawn_blocking(move || {
        app_state.core().list_vaults().map_err(IpcError::from)
    })
    .await
    .map_err(|_| IpcError::StateUnavailable)??;
    commands::log_debug("vault", "Handled list_vaults IPC request.");
    Ok(response)
}

/// Handles the `move_vault` IPC command.
#[tauri::command]
pub(crate) async fn move_vault(
    vault_id: String,
    new_parent_path: String,
    state: State<'_, AppState>,
) -> Result<VaultMutationResultDto, IpcError> {
    let app_state = state.inner().clone();
    let response = tauri::async_runtime::spawn_blocking(move || {
        app_state
            .core()
            .move_vault(&vault_id, &new_parent_path)
            .map_err(IpcError::from)
    })
    .await
    .map_err(|_| IpcError::StateUnavailable)??;
    commands::log_debug("vault", "Handled move_vault IPC request.");
    Ok(response)
}

/// Handles the `open_vault` IPC command, requiring an explicit or saved active vault path.
#[tauri::command]
pub(crate) async fn open_vault(
    raw_path: Option<String>,
    seed_if_empty: Option<bool>,
    must_exist: Option<bool>,
    state: State<'_, AppState>,
) -> Result<VaultSnapshotDto, IpcError> {
    let app_state = state.inner().clone();
    let require_existing = must_exist.unwrap_or(false);
    let response = tauri::async_runtime::spawn_blocking(move || {
        if require_existing {
            let explicit = raw_path
                .as_deref()
                .and_then(trim_non_empty)
                .ok_or(IpcError::Core(CoreError::EmptyVaultPath))?;
            return app_state
                .core()
                .open_existing_vault(&explicit)
                .map_err(IpcError::from);
        }

        let preferred = app_state
            .core()
            .preferred_startup_vault_path()
            .ok()
            .flatten();
        let target_path = resolve_open_vault_target(raw_path.as_deref(), preferred.as_deref())?;
        app_state
            .core()
            .open_vault(&target_path, seed_if_empty.unwrap_or(true))
            .map_err(IpcError::from)
    })
    .await
    .map_err(|_| IpcError::StateUnavailable)??;
    if require_existing {
        commands::log_debug("vault", "Handled open_vault (existing) IPC request.");
    } else {
        commands::log_debug("vault", "Handled open_vault IPC request.");
    }
    Ok(response)
}

/// Handles the `remove_vault_from_list` IPC command.
#[tauri::command]
pub(crate) async fn remove_vault_from_list(
    vault_id: String,
    state: State<'_, AppState>,
) -> Result<VaultRegistrySnapshotDto, IpcError> {
    let app_state = state.inner().clone();
    let response = tauri::async_runtime::spawn_blocking(move || {
        app_state
            .core()
            .remove_vault_from_list(&vault_id)
            .map_err(IpcError::from)
    })
    .await
    .map_err(|_| IpcError::StateUnavailable)??;
    commands::log_debug("vault", "Handled remove_vault_from_list IPC request.");
    Ok(response)
}

/// Handles the `rename_vault` IPC command.
#[tauri::command]
pub(crate) async fn rename_vault(
    vault_id: String,
    new_name: String,
    state: State<'_, AppState>,
) -> Result<VaultMutationResultDto, IpcError> {
    let app_state = state.inner().clone();
    let response = tauri::async_runtime::spawn_blocking(move || {
        app_state
            .core()
            .rename_vault(&vault_id, &new_name)
            .map_err(IpcError::from)
    })
    .await
    .map_err(|_| IpcError::StateUnavailable)??;
    commands::log_debug("vault", "Handled rename_vault IPC request.");
    Ok(response)
}

/// Handles the `set_vault_path` IPC command.
#[tauri::command]
pub(crate) async fn set_vault_path(
    raw_path: String,
    state: State<'_, AppState>,
) -> Result<RuntimeStatusDto, IpcError> {
    let app_state = state.inner().clone();
    let response = tauri::async_runtime::spawn_blocking(move || {
        app_state
            .core()
            .set_vault_path(&raw_path)
            .map_err(IpcError::from)
    })
    .await
    .map_err(|_| IpcError::StateUnavailable)??;
    commands::log_debug("transport", "Handled set_vault_path IPC request.");
    Ok(response)
}

/// Handles the `start_server` IPC command (desktop only; returns error on mobile).
#[tauri::command]
pub(crate) async fn start_server(state: State<'_, AppState>) -> Result<ServerStatusDto, IpcError> {
    let app_state = state.inner().clone();
    let response = tauri::async_runtime::spawn_blocking(move || app_state.start_server())
        .await
        .map_err(|_| IpcError::StateUnavailable)??;
    commands::log_debug("transport", "Handled start_server IPC request.");
    Ok(response)
}

/// Handles the `stop_server` IPC command (desktop only; returns error on mobile).
#[tauri::command]
pub(crate) async fn stop_server(state: State<'_, AppState>) -> Result<ServerStatusDto, IpcError> {
    let app_state = state.inner().clone();
    let response = tauri::async_runtime::spawn_blocking(move || app_state.stop_server())
        .await
        .map_err(|_| IpcError::StateUnavailable)??;
    commands::log_debug("transport", "Handled stop_server IPC request.");
    Ok(response)
}

/// Handles the `trim_memory` IPC command, evicting cached WASM modules and shrinking `SQLite` cache.
#[tauri::command]
pub(crate) async fn trim_memory(
    state: State<'_, AppState>,
) -> Result<MemoryTrimReportDto, IpcError> {
    let app_state = state.inner().clone();
    let response = tauri::async_runtime::spawn_blocking(move || {
        app_state.core().trim_memory().map_err(IpcError::from)
    })
    .await
    .map_err(|_| IpcError::StateUnavailable)??;
    commands::log_debug("transport", "Handled trim_memory IPC request.");
    Ok(response)
}

/// Resolves an explicit or previously saved startup vault path, rejecting unselected launches.
fn resolve_open_vault_target(
    raw_path: Option<&str>,
    preferred_startup_path: Option<&str>,
) -> Result<String, IpcError> {
    let explicit = raw_path.and_then(trim_non_empty);
    let preferred = preferred_startup_path.and_then(trim_non_empty);
    explicit
        .or(preferred)
        .ok_or(IpcError::Core(CoreError::EmptyVaultPath))
}

/// Trims surrounding whitespace from `value`, returning `None` when the result is empty.
fn trim_non_empty(value: &str) -> Option<String> {
    let trimmed = value.trim();
    (!trimmed.is_empty()).then(|| trimmed.to_owned())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn resolve_open_vault_target_prefers_explicit_then_saved_and_rejects_unselected() {
        assert_eq!(
            resolve_open_vault_target(Some("  /home/user/Explicit  "), Some("/home/user/Saved"))
                .expect("explicit vault path must win"),
            "/home/user/Explicit"
        );
        assert_eq!(
            resolve_open_vault_target(None, Some("  /home/user/Saved  "))
                .expect("saved startup vault must be used when raw_path is omitted"),
            "/home/user/Saved"
        );
        assert_eq!(
            resolve_open_vault_target(Some("   "), Some("/home/user/Saved"))
                .expect("blank raw_path must fall back to saved startup vault"),
            "/home/user/Saved"
        );
        for (raw, preferred) in [(None, None), (Some(""), None), (Some("   "), Some("   "))] {
            assert!(
                matches!(
                    resolve_open_vault_target(raw, preferred),
                    Err(IpcError::Core(CoreError::EmptyVaultPath))
                ),
                "unselected vault must fail with EmptyVaultPath instead of creating a hidden default vault"
            );
        }
    }
}
