// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Vault lifecycle, registry, runtime status, and embedded server IPC commands.

use std::env;
use std::path::PathBuf;

use stratomicon_core::CoreError;
use tauri::{AppHandle, Manager, State};

use crate::commands;
use crate::dto::{VaultMutationResultDto, VaultRegistrySnapshotDto, VaultSnapshotDto};
use crate::ipc::{AppState, IpcError, RuntimeStatusResponse};
use crate::server_manager::EmbeddedServerStatusDto;

/// Default vault subfolder name inside the platform local application data directory.
const DEFAULT_VAULT_SUBDIRECTORY: &str = "vault";

/// Handles the `close_vault` IPC command, cleanly unloading the active vault and external plugins.
#[tauri::command]
#[allow(clippy::needless_pass_by_value)]
pub(crate) fn close_vault(state: State<'_, AppState>) -> Result<RuntimeStatusResponse, IpcError> {
    let response = state.close_vault()?;
    commands::log_debug("vault", "Handled close_vault IPC request.");
    Ok(response)
}

/// Handles the `create_vault` IPC command.
#[tauri::command]
#[allow(clippy::needless_pass_by_value)]
pub(crate) fn create_vault(
    parent_path: &str,
    vault_name: &str,
    seed_if_empty: Option<bool>,
    state: State<'_, AppState>,
) -> Result<VaultMutationResultDto, IpcError> {
    let response = state.create_vault(parent_path, vault_name, seed_if_empty.unwrap_or(false))?;
    commands::log_debug("vault", "Handled create_vault IPC request.");
    Ok(response)
}

/// Handles the `get_runtime_status` IPC command.
#[tauri::command]
#[allow(clippy::needless_pass_by_value)]
pub(crate) fn get_runtime_status(
    state: State<'_, AppState>,
) -> Result<RuntimeStatusResponse, IpcError> {
    let response = state.get_runtime_status()?;
    commands::log_debug("transport", "Handled get_runtime_status IPC request.");
    Ok(response)
}

/// Handles the `get_server_status` IPC command.
#[tauri::command]
#[allow(clippy::needless_pass_by_value)]
pub(crate) fn get_server_status(
    state: State<'_, AppState>,
) -> Result<EmbeddedServerStatusDto, IpcError> {
    let response = state.get_server_status()?;
    commands::log_debug("transport", "Handled get_server_status IPC request.");
    Ok(response)
}

/// Handles the `list_vaults` IPC command.
#[tauri::command]
#[allow(clippy::needless_pass_by_value)]
pub(crate) fn list_vaults(
    state: State<'_, AppState>,
) -> Result<VaultRegistrySnapshotDto, IpcError> {
    let response = state.list_vaults()?;
    commands::log_debug("vault", "Handled list_vaults IPC request.");
    Ok(response)
}

/// Handles the `move_vault` IPC command.
#[tauri::command]
#[allow(clippy::needless_pass_by_value)]
pub(crate) fn move_vault(
    vault_id: &str,
    new_parent_path: &str,
    state: State<'_, AppState>,
) -> Result<VaultMutationResultDto, IpcError> {
    let response = state.move_vault(vault_id, new_parent_path)?;
    commands::log_debug("vault", "Handled move_vault IPC request.");
    Ok(response)
}

/// Handles the `open_vault` IPC command, preferring the saved active vault before falling back
/// to the platform app-local data vault when `raw_path` is omitted.
#[tauri::command]
#[allow(clippy::needless_pass_by_value)]
pub(crate) fn open_vault(
    raw_path: Option<String>,
    seed_if_empty: Option<bool>,
    must_exist: Option<bool>,
    app_handle: AppHandle,
    state: State<'_, AppState>,
) -> Result<VaultSnapshotDto, IpcError> {
    if must_exist.unwrap_or(false) {
        let explicit = raw_path
            .filter(|candidate| !candidate.trim().is_empty())
            .ok_or(IpcError::Core(CoreError::EmptyVaultPath))?;
        let response = state.open_existing_vault(&explicit)?;
        commands::log_debug("vault", "Handled open_vault (existing) IPC request.");
        return Ok(response);
    }

    let preferred = state.preferred_startup_vault_path().ok().flatten();
    let target_path = resolve_vault_path(raw_path.or(preferred), &app_handle);
    let response = state.open_vault(&target_path, seed_if_empty.unwrap_or(true))?;
    commands::log_debug("vault", "Handled open_vault IPC request.");
    Ok(response)
}

/// Handles the `remove_vault_from_list` IPC command.
#[tauri::command]
#[allow(clippy::needless_pass_by_value)]
pub(crate) fn remove_vault_from_list(
    vault_id: &str,
    state: State<'_, AppState>,
) -> Result<VaultRegistrySnapshotDto, IpcError> {
    let response = state.remove_vault_from_list(vault_id)?;
    commands::log_debug("vault", "Handled remove_vault_from_list IPC request.");
    Ok(response)
}

/// Handles the `rename_vault` IPC command.
#[tauri::command]
#[allow(clippy::needless_pass_by_value)]
pub(crate) fn rename_vault(
    vault_id: &str,
    new_name: &str,
    state: State<'_, AppState>,
) -> Result<VaultMutationResultDto, IpcError> {
    let response = state.rename_vault(vault_id, new_name)?;
    commands::log_debug("vault", "Handled rename_vault IPC request.");
    Ok(response)
}

/// Handles the `set_vault_path` IPC command.
#[tauri::command]
#[allow(clippy::needless_pass_by_value)]
pub(crate) fn set_vault_path(
    raw_path: &str,
    state: State<'_, AppState>,
) -> Result<RuntimeStatusResponse, IpcError> {
    let response = state.set_vault_path(raw_path)?;
    commands::log_debug("transport", "Handled set_vault_path IPC request.");
    Ok(response)
}

/// Handles the `start_server` IPC command (desktop only; returns error on mobile).
#[tauri::command]
#[allow(clippy::needless_pass_by_value)]
pub(crate) fn start_server(
    state: State<'_, AppState>,
) -> Result<EmbeddedServerStatusDto, IpcError> {
    let response = state.start_server()?;
    commands::log_debug("transport", "Handled start_server IPC request.");
    Ok(response)
}

/// Handles the `stop_server` IPC command (desktop only; returns error on mobile).
#[tauri::command]
#[allow(clippy::needless_pass_by_value)]
pub(crate) fn stop_server(state: State<'_, AppState>) -> Result<EmbeddedServerStatusDto, IpcError> {
    let response = state.stop_server()?;
    commands::log_debug("transport", "Handled stop_server IPC request.");
    Ok(response)
}

/// Resolves an explicit vault path or falls back to the platform app-local vault directory.
fn resolve_vault_path(raw_path: Option<String>, app_handle: &AppHandle) -> String {
    if let Some(explicit) = raw_path {
        if !explicit.trim().is_empty() {
            return explicit;
        }
    }

    let fallback_root: PathBuf = app_handle
        .path()
        .app_local_data_dir()
        .unwrap_or_else(|_| env::temp_dir().join("stratomicon"));
    fallback_root
        .join(DEFAULT_VAULT_SUBDIRECTORY)
        .to_string_lossy()
        .into_owned()
}
