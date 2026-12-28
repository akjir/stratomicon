// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Vault lifecycle, registry, runtime status, and embedded server IPC commands.

use stratomicon_core::CoreError;
use tauri::ipc::Response;
use tauri::State;

use crate::commands;
use crate::dto::VaultSnapshotDto;
use crate::ipc::{AppState, IpcError};

/// Handles the `close_vault` IPC command, cleanly unloading the active vault and external plugins.
#[tauri::command]
pub(crate) async fn close_vault(state: State<'_, AppState>) -> Result<Response, IpcError> {
    commands::run_blocking_ipc(
        state.inner(),
        "vault",
        "Handled close_vault IPC request.",
        |app_state| app_state.close_vault(),
    )
    .await
}

/// Handles the `create_vault` IPC command.
#[tauri::command]
pub(crate) async fn create_vault(
    parent_path: String,
    vault_name: String,
    seed_if_empty: Option<bool>,
    state: State<'_, AppState>,
) -> Result<Response, IpcError> {
    commands::run_blocking_ipc(
        state.inner(),
        "vault",
        "Handled create_vault IPC request.",
        move |app_state| {
            app_state
                .core()
                .create_vault(&parent_path, &vault_name, seed_if_empty.unwrap_or(false))
        },
    )
    .await
}

/// Handles the `get_runtime_status` IPC command.
#[tauri::command]
pub(crate) async fn get_runtime_status(state: State<'_, AppState>) -> Result<Response, IpcError> {
    commands::run_blocking_ipc(
        state.inner(),
        "transport",
        "Handled get_runtime_status IPC request.",
        |app_state| app_state.core().get_runtime_status(),
    )
    .await
}

/// Handles the `get_server_status` IPC command.
#[tauri::command]
pub(crate) async fn get_server_status(state: State<'_, AppState>) -> Result<Response, IpcError> {
    commands::run_blocking_ipc(
        state.inner(),
        "transport",
        "Handled get_server_status IPC request.",
        |app_state| app_state.get_server_status(),
    )
    .await
}

/// Handles the `get_vault_snapshot` IPC command.
#[tauri::command]
pub(crate) async fn get_vault_snapshot(state: State<'_, AppState>) -> Result<Response, IpcError> {
    commands::run_blocking_ipc(
        state.inner(),
        "vault",
        "Handled get_vault_snapshot IPC request.",
        |app_state| app_state.core().get_vault_snapshot(),
    )
    .await
}

/// Handles the `list_vaults` IPC command.
#[tauri::command]
pub(crate) async fn list_vaults(state: State<'_, AppState>) -> Result<Response, IpcError> {
    commands::run_blocking_ipc(
        state.inner(),
        "vault",
        "Handled list_vaults IPC request.",
        |app_state| app_state.core().list_vaults(),
    )
    .await
}

/// Handles the `move_vault` IPC command.
#[tauri::command]
pub(crate) async fn move_vault(
    vault_id: String,
    new_parent_path: String,
    state: State<'_, AppState>,
) -> Result<Response, IpcError> {
    commands::run_blocking_ipc(
        state.inner(),
        "vault",
        "Handled move_vault IPC request.",
        move |app_state| app_state.core().move_vault(&vault_id, &new_parent_path),
    )
    .await
}

/// Handles the `open_vault` IPC command, requiring an explicit or saved active vault path.
#[tauri::command]
pub(crate) async fn open_vault(
    raw_path: Option<String>,
    seed_if_empty: Option<bool>,
    must_exist: Option<bool>,
    state: State<'_, AppState>,
) -> Result<Response, IpcError> {
    let require_existing = must_exist.unwrap_or(false);
    let debug_message = if require_existing {
        "Handled open_vault (existing) IPC request."
    } else {
        "Handled open_vault IPC request."
    };
    commands::run_blocking_ipc(state.inner(), "vault", debug_message, move |app_state| {
        execute_open_vault(
            &app_state,
            raw_path.as_deref(),
            seed_if_empty,
            Some(require_existing),
        )
    })
    .await
}

/// Handles the `remove_vault_from_list` IPC command.
#[tauri::command]
pub(crate) async fn remove_vault_from_list(
    vault_id: String,
    state: State<'_, AppState>,
) -> Result<Response, IpcError> {
    commands::run_blocking_ipc(
        state.inner(),
        "vault",
        "Handled remove_vault_from_list IPC request.",
        move |app_state| app_state.core().remove_vault_from_list(&vault_id),
    )
    .await
}

/// Handles the `rename_vault` IPC command.
#[tauri::command]
pub(crate) async fn rename_vault(
    vault_id: String,
    new_name: String,
    state: State<'_, AppState>,
) -> Result<Response, IpcError> {
    commands::run_blocking_ipc(
        state.inner(),
        "vault",
        "Handled rename_vault IPC request.",
        move |app_state| app_state.core().rename_vault(&vault_id, &new_name),
    )
    .await
}

/// Handles the `set_vault_path` IPC command.
#[tauri::command]
pub(crate) async fn set_vault_path(
    raw_path: String,
    state: State<'_, AppState>,
) -> Result<Response, IpcError> {
    commands::run_blocking_ipc(
        state.inner(),
        "transport",
        "Handled set_vault_path IPC request.",
        move |app_state| app_state.core().set_vault_path(&raw_path),
    )
    .await
}

/// Handles the `start_server` IPC command (desktop only; returns error on mobile).
#[tauri::command]
pub(crate) async fn start_server(state: State<'_, AppState>) -> Result<Response, IpcError> {
    commands::run_blocking_ipc(
        state.inner(),
        "transport",
        "Handled start_server IPC request.",
        |app_state| app_state.start_server(),
    )
    .await
}

/// Handles the `stop_server` IPC command (desktop only; returns error on mobile).
#[tauri::command]
pub(crate) async fn stop_server(state: State<'_, AppState>) -> Result<Response, IpcError> {
    commands::run_blocking_ipc(
        state.inner(),
        "transport",
        "Handled stop_server IPC request.",
        |app_state| app_state.stop_server(),
    )
    .await
}

/// Handles the `trim_memory` IPC command, evicting cached WASM modules and shrinking `SQLite` cache.
#[tauri::command]
pub(crate) async fn trim_memory(state: State<'_, AppState>) -> Result<Response, IpcError> {
    commands::run_blocking_ipc(
        state.inner(),
        "transport",
        "Handled trim_memory IPC request.",
        |app_state| app_state.core().trim_memory(),
    )
    .await
}

/// Executes the blocking `open_vault` body against `app_state`.
fn execute_open_vault(
    app_state: &AppState,
    raw_path: Option<&str>,
    seed_if_empty: Option<bool>,
    must_exist: Option<bool>,
) -> Result<VaultSnapshotDto, IpcError> {
    if must_exist.unwrap_or(false) {
        let explicit = raw_path
            .and_then(trim_non_empty)
            .ok_or(IpcError::Core(CoreError::EmptyVaultPath))?;
        return app_state
            .core()
            .open_existing_vault(&explicit)
            .map_err(IpcError::from);
    }

    let target_path = if let Some(explicit) = raw_path.and_then(trim_non_empty) {
        explicit
    } else {
        let preferred = app_state.core().preferred_startup_vault_path()?;
        resolve_open_vault_target(None, preferred.as_deref())?
    };
    app_state
        .core()
        .open_vault(&target_path, seed_if_empty.unwrap_or(true))
        .map_err(IpcError::from)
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
    fn open_vault_must_propagate_state_unavailable_when_core_mutex_is_poisoned() {
        use std::panic;
        use std::thread;

        use stratomicon_core::RuntimeMode;

        let state = AppState::new(RuntimeMode::LocalVault);
        let shared = state.core().shared_core();
        let poison = thread::spawn(move || {
            let _guard = shared.lock().expect("lock core before poisoning");
            panic::resume_unwind(Box::new("intentional poison"));
        });
        assert!(poison.join().is_err());

        for candidate_path in [None, Some("   "), Some("/tmp/explicit-vault")] {
            let outcome = execute_open_vault(&state, candidate_path, None, None);
            assert!(
                matches!(outcome, Err(IpcError::StateUnavailable)),
                "poisoned CoreApi mutex for raw_path={candidate_path:?} must return StateUnavailable, got: {outcome:?}"
            );
        }
    }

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
