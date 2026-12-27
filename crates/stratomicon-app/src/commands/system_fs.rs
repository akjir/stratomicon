// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Desktop-only `context.systemFs` Tauri IPC command handlers (`STRAT-PLUGIN 0.3.0`).
//!
//! Every handler verifies explicit hash-pinned plugin host-permission approval off the UI thread
//! under a short [`AppState`] lock before releasing the lock and executing OS filesystem, Trash,
//! watcher, or process operations on Tauri's blocking worker pool.

use std::sync::atomic::AtomicBool;

use stratomicon_core::PluginPermission;
use tauri::{AppHandle, State};

use crate::commands;
use crate::dto::{
    ResolvedSystemFileOpenDto, SystemAppInfoDto, SystemDirListingDto, SystemFileBinaryDto,
    SystemFsBatchOutcomeDto, SystemFsCapabilitiesDto, SystemFsCompressOptionsDto,
    SystemFsDeleteOptionsDto, SystemFsEntryDto, SystemFsListOptionsDto, SystemFsRecentsOptionsDto,
    SystemFsSearchOptionsDto, SystemFsTransferOptionsDto, SystemPlaceEntryDto, SystemTrashEntryDto,
};
use crate::ipc::{AppState, IpcError};
use crate::system_fs;

/// Handles the `plugin_resolve_system_file_open` IPC command (`system_fs:read`).
#[tauri::command]
pub(crate) async fn plugin_resolve_system_file_open(
    plugin_id: String,
    path: String,
    mime_type: Option<String>,
    state: State<'_, AppState>,
) -> Result<ResolvedSystemFileOpenDto, IpcError> {
    run_system_fs_state(
        state.inner(),
        "Handled plugin_resolve_system_file_open IPC request.",
        move |app_state| {
            app_state.plugin_resolve_system_file_open(&plugin_id, &path, mime_type.as_deref())
        },
    )
    .await
}

/// Handles the `read_system_file_grant_base64` IPC command scoped strictly to a live capability token.
#[tauri::command]
pub(crate) async fn read_system_file_grant_base64(
    token: String,
    state: State<'_, AppState>,
) -> Result<SystemFileBinaryDto, IpcError> {
    run_system_fs_state(
        state.inner(),
        "Handled read_system_file_grant_base64 IPC request.",
        move |app_state| app_state.read_system_file_grant_base64(&token),
    )
    .await
}

/// Handles the `revoke_system_file_grant` IPC command revoking a single capability grant token.
#[tauri::command]
pub(crate) async fn revoke_system_file_grant(
    token: String,
    state: State<'_, AppState>,
) -> Result<bool, IpcError> {
    run_system_fs_state(
        state.inner(),
        "Handled revoke_system_file_grant IPC request.",
        move |app_state| app_state.revoke_system_file_grant(&token),
    )
    .await
}

/// Handles the `plugin_system_fs_cancel_job` IPC command (requires any active `system_fs:*` permission).
#[tauri::command]
pub(crate) async fn plugin_system_fs_cancel_job(
    plugin_id: String,
    job_id: String,
    state: State<'_, AppState>,
) -> Result<bool, IpcError> {
    run_system_fs_state(
        state.inner(),
        "Handled plugin_system_fs_cancel_job IPC request.",
        move |app_state| app_state.plugin_system_fs_cancel_job(&plugin_id, &job_id),
    )
    .await
}

/// Handles the `plugin_system_fs_compress_entries` IPC command (`system_fs:write`).
#[tauri::command]
pub(crate) async fn plugin_system_fs_compress_entries(
    plugin_id: String,
    paths: Vec<String>,
    target_archive_path: String,
    options: Option<SystemFsCompressOptionsDto>,
    state: State<'_, AppState>,
) -> Result<SystemFsEntryDto, IpcError> {
    let compress_options = options.unwrap_or_default();
    let job_id = compress_options.job_id.clone();
    run_system_fs_job(
        state.inner(),
        plugin_id,
        PluginPermission::SystemFsWrite,
        job_id,
        "Handled plugin_system_fs_compress_entries IPC request.",
        move |cancel_flag| {
            system_fs::compress_entries(
                &paths,
                &target_archive_path,
                &compress_options,
                cancel_flag,
            )
        },
    )
    .await
}

/// Handles the `plugin_system_fs_copy_entries` IPC command (`system_fs:write`).
#[tauri::command]
pub(crate) async fn plugin_system_fs_copy_entries(
    plugin_id: String,
    source_paths: Vec<String>,
    target_dir: String,
    options: Option<SystemFsTransferOptionsDto>,
    state: State<'_, AppState>,
) -> Result<Vec<SystemFsBatchOutcomeDto>, IpcError> {
    let transfer_options = options.unwrap_or_default();
    let job_id = transfer_options.job_id.clone();
    run_system_fs_job(
        state.inner(),
        plugin_id,
        PluginPermission::SystemFsWrite,
        job_id,
        "Handled plugin_system_fs_copy_entries IPC request.",
        move |cancel_flag| {
            system_fs::copy_entries(&source_paths, &target_dir, &transfer_options, cancel_flag)
        },
    )
    .await
}

/// Handles the `plugin_system_fs_create_directory` IPC command (`system_fs:write`).
#[tauri::command]
pub(crate) async fn plugin_system_fs_create_directory(
    plugin_id: String,
    parent_path: String,
    name: String,
    state: State<'_, AppState>,
) -> Result<SystemFsEntryDto, IpcError> {
    run_system_fs(
        state.inner(),
        plugin_id,
        PluginPermission::SystemFsWrite,
        "Handled plugin_system_fs_create_directory IPC request.",
        move || system_fs::create_directory(&parent_path, &name),
    )
    .await
}

/// Handles the `plugin_system_fs_create_file` IPC command (`system_fs:write`).
#[tauri::command]
pub(crate) async fn plugin_system_fs_create_file(
    plugin_id: String,
    parent_path: String,
    name: String,
    state: State<'_, AppState>,
) -> Result<SystemFsEntryDto, IpcError> {
    run_system_fs(
        state.inner(),
        plugin_id,
        PluginPermission::SystemFsWrite,
        "Handled plugin_system_fs_create_file IPC request.",
        move || system_fs::create_file(&parent_path, &name),
    )
    .await
}

/// Handles the `plugin_system_fs_delete_permanently` IPC command (`system_fs:write`).
#[tauri::command]
pub(crate) async fn plugin_system_fs_delete_permanently(
    plugin_id: String,
    paths: Vec<String>,
    options: Option<SystemFsDeleteOptionsDto>,
    state: State<'_, AppState>,
) -> Result<(), IpcError> {
    let job_id = options.and_then(|delete_options| delete_options.job_id);
    run_system_fs_job(
        state.inner(),
        plugin_id,
        PluginPermission::SystemFsWrite,
        job_id,
        "Handled plugin_system_fs_delete_permanently IPC request.",
        move |cancel_flag| system_fs::delete_permanently(&paths, cancel_flag),
    )
    .await
}

/// Handles the `plugin_system_fs_empty_trash` IPC command (`system_fs:trash`).
#[tauri::command]
pub(crate) async fn plugin_system_fs_empty_trash(
    plugin_id: String,
    state: State<'_, AppState>,
) -> Result<(), IpcError> {
    run_system_fs(
        state.inner(),
        plugin_id,
        PluginPermission::SystemFsTrash,
        "Handled plugin_system_fs_empty_trash IPC request.",
        system_fs::empty_trash,
    )
    .await
}

/// Handles the `plugin_system_fs_get_capabilities` IPC command without throwing on unapproved permissions.
#[tauri::command]
pub(crate) async fn plugin_system_fs_get_capabilities(
    plugin_id: String,
    state: State<'_, AppState>,
) -> Result<SystemFsCapabilitiesDto, IpcError> {
    run_system_fs_state(
        state.inner(),
        "Handled plugin_system_fs_get_capabilities IPC request.",
        move |app_state| app_state.plugin_system_fs_capabilities(&plugin_id),
    )
    .await
}

/// Handles the `plugin_system_fs_list_directory` IPC command (`system_fs:read`).
#[tauri::command]
pub(crate) async fn plugin_system_fs_list_directory(
    plugin_id: String,
    path: String,
    options: Option<SystemFsListOptionsDto>,
    state: State<'_, AppState>,
) -> Result<SystemDirListingDto, IpcError> {
    let include_hidden = options.is_some_and(|list_options| list_options.include_hidden);
    run_system_fs(
        state.inner(),
        plugin_id,
        PluginPermission::SystemFsRead,
        "Handled plugin_system_fs_list_directory IPC request.",
        move || system_fs::list_directory(&path, include_hidden),
    )
    .await
}

/// Handles the `plugin_system_fs_list_open_with_apps` IPC command (`os:launch`).
#[tauri::command]
pub(crate) async fn plugin_system_fs_list_open_with_apps(
    plugin_id: String,
    path: String,
    state: State<'_, AppState>,
) -> Result<Vec<SystemAppInfoDto>, IpcError> {
    run_system_fs(
        state.inner(),
        plugin_id,
        PluginPermission::OsLaunch,
        "Handled plugin_system_fs_list_open_with_apps IPC request.",
        move || system_fs::list_open_with_apps(&path),
    )
    .await
}

/// Handles the `plugin_system_fs_list_places` IPC command (`system_fs:read`).
#[tauri::command]
pub(crate) async fn plugin_system_fs_list_places(
    plugin_id: String,
    state: State<'_, AppState>,
) -> Result<Vec<SystemPlaceEntryDto>, IpcError> {
    run_system_fs(
        state.inner(),
        plugin_id,
        PluginPermission::SystemFsRead,
        "Handled plugin_system_fs_list_places IPC request.",
        || {
            #[cfg(not(target_os = "android"))]
            {
                Ok(system_fs::list_places())
            }
            #[cfg(target_os = "android")]
            {
                system_fs::list_places()
            }
        },
    )
    .await
}

/// Handles the `plugin_system_fs_list_recents` IPC command (`system_fs:read`).
#[tauri::command]
pub(crate) async fn plugin_system_fs_list_recents(
    plugin_id: String,
    options: Option<SystemFsRecentsOptionsDto>,
    state: State<'_, AppState>,
) -> Result<Vec<SystemFsEntryDto>, IpcError> {
    let limit = options.and_then(|recents_options| recents_options.limit);
    run_system_fs(
        state.inner(),
        plugin_id,
        PluginPermission::SystemFsRead,
        "Handled plugin_system_fs_list_recents IPC request.",
        move || {
            #[cfg(not(target_os = "android"))]
            {
                Ok(system_fs::list_recents(limit))
            }
            #[cfg(target_os = "android")]
            {
                system_fs::list_recents(limit)
            }
        },
    )
    .await
}

/// Handles the `plugin_system_fs_list_trash` IPC command (`system_fs:trash`).
#[tauri::command]
pub(crate) async fn plugin_system_fs_list_trash(
    plugin_id: String,
    state: State<'_, AppState>,
) -> Result<Vec<SystemTrashEntryDto>, IpcError> {
    run_system_fs(
        state.inner(),
        plugin_id,
        PluginPermission::SystemFsTrash,
        "Handled plugin_system_fs_list_trash IPC request.",
        system_fs::list_trash,
    )
    .await
}

/// Handles the `plugin_system_fs_move_entries` IPC command (`system_fs:write`).
#[tauri::command]
pub(crate) async fn plugin_system_fs_move_entries(
    plugin_id: String,
    source_paths: Vec<String>,
    target_dir: String,
    options: Option<SystemFsTransferOptionsDto>,
    state: State<'_, AppState>,
) -> Result<Vec<SystemFsBatchOutcomeDto>, IpcError> {
    let transfer_options = options.unwrap_or_default();
    let job_id = transfer_options.job_id.clone();
    run_system_fs_job(
        state.inner(),
        plugin_id,
        PluginPermission::SystemFsWrite,
        job_id,
        "Handled plugin_system_fs_move_entries IPC request.",
        move |cancel_flag| {
            system_fs::move_entries(&source_paths, &target_dir, &transfer_options, cancel_flag)
        },
    )
    .await
}

/// Handles the `plugin_system_fs_open_terminal` IPC command (`os:launch`).
#[tauri::command]
pub(crate) async fn plugin_system_fs_open_terminal(
    plugin_id: String,
    directory_path: String,
    state: State<'_, AppState>,
) -> Result<(), IpcError> {
    run_system_fs(
        state.inner(),
        plugin_id,
        PluginPermission::OsLaunch,
        "Handled plugin_system_fs_open_terminal IPC request.",
        move || system_fs::open_terminal(&directory_path),
    )
    .await
}

/// Handles the `plugin_system_fs_open_with_app` IPC command (`os:launch`).
#[tauri::command]
pub(crate) async fn plugin_system_fs_open_with_app(
    plugin_id: String,
    path: String,
    app_id: Option<String>,
    app_handle: AppHandle,
    state: State<'_, AppState>,
) -> Result<(), IpcError> {
    run_system_fs(
        state.inner(),
        plugin_id,
        PluginPermission::OsLaunch,
        "Handled plugin_system_fs_open_with_app IPC request.",
        move || system_fs::open_with_app(&path, app_id.as_deref(), &app_handle),
    )
    .await
}

/// Handles the `plugin_system_fs_rename_entry` IPC command (`system_fs:write`).
#[tauri::command]
pub(crate) async fn plugin_system_fs_rename_entry(
    plugin_id: String,
    path: String,
    new_name: String,
    state: State<'_, AppState>,
) -> Result<SystemFsEntryDto, IpcError> {
    run_system_fs(
        state.inner(),
        plugin_id,
        PluginPermission::SystemFsWrite,
        "Handled plugin_system_fs_rename_entry IPC request.",
        move || system_fs::rename_entry(&path, &new_name),
    )
    .await
}

/// Handles the `plugin_system_fs_restore_trash_entries` IPC command (`system_fs:trash`).
#[tauri::command]
pub(crate) async fn plugin_system_fs_restore_trash_entries(
    plugin_id: String,
    ids: Vec<String>,
    state: State<'_, AppState>,
) -> Result<(), IpcError> {
    run_system_fs(
        state.inner(),
        plugin_id,
        PluginPermission::SystemFsTrash,
        "Handled plugin_system_fs_restore_trash_entries IPC request.",
        move || system_fs::restore_trash_entries(&ids),
    )
    .await
}

/// Handles the `plugin_system_fs_search_directory` IPC command (`system_fs:read`).
#[tauri::command]
pub(crate) async fn plugin_system_fs_search_directory(
    plugin_id: String,
    root_path: String,
    options: Option<SystemFsSearchOptionsDto>,
    state: State<'_, AppState>,
) -> Result<Vec<SystemFsEntryDto>, IpcError> {
    let search_options = options.unwrap_or_default();
    let job_id = search_options.job_id.clone();
    run_system_fs_job(
        state.inner(),
        plugin_id,
        PluginPermission::SystemFsRead,
        job_id,
        "Handled plugin_system_fs_search_directory IPC request.",
        move |cancel_flag| system_fs::search_directory(&root_path, &search_options, cancel_flag),
    )
    .await
}

/// Handles the `plugin_system_fs_set_executable` IPC command (`system_fs:write`).
#[tauri::command]
pub(crate) async fn plugin_system_fs_set_executable(
    plugin_id: String,
    path: String,
    executable: bool,
    state: State<'_, AppState>,
) -> Result<SystemFsEntryDto, IpcError> {
    run_system_fs(
        state.inner(),
        plugin_id,
        PluginPermission::SystemFsWrite,
        "Handled plugin_system_fs_set_executable IPC request.",
        move || system_fs::set_executable(&path, executable),
    )
    .await
}

/// Handles the `plugin_system_fs_stat_path` IPC command (`system_fs:read`).
#[tauri::command]
pub(crate) async fn plugin_system_fs_stat_path(
    plugin_id: String,
    path: String,
    state: State<'_, AppState>,
) -> Result<SystemFsEntryDto, IpcError> {
    run_system_fs(
        state.inner(),
        plugin_id,
        PluginPermission::SystemFsRead,
        "Handled plugin_system_fs_stat_path IPC request.",
        move || system_fs::stat_path(&path),
    )
    .await
}

/// Handles the `plugin_system_fs_trash_entries` IPC command (`system_fs:trash`).
#[tauri::command]
pub(crate) async fn plugin_system_fs_trash_entries(
    plugin_id: String,
    paths: Vec<String>,
    state: State<'_, AppState>,
) -> Result<(), IpcError> {
    run_system_fs(
        state.inner(),
        plugin_id,
        PluginPermission::SystemFsTrash,
        "Handled plugin_system_fs_trash_entries IPC request.",
        move || system_fs::trash_entries(&paths),
    )
    .await
}

/// Handles the `plugin_system_fs_unwatch_directory` IPC command (`system_fs:read`).
#[tauri::command]
pub(crate) async fn plugin_system_fs_unwatch_directory(
    plugin_id: String,
    watch_id: String,
    state: State<'_, AppState>,
) -> Result<bool, IpcError> {
    run_system_fs_state(
        state.inner(),
        "Handled plugin_system_fs_unwatch_directory IPC request.",
        move |app_state| app_state.plugin_system_fs_unwatch_directory(&plugin_id, &watch_id),
    )
    .await
}

/// Handles the `plugin_system_fs_watch_directory` IPC command (`system_fs:read`).
#[tauri::command]
pub(crate) async fn plugin_system_fs_watch_directory(
    plugin_id: String,
    path: String,
    state: State<'_, AppState>,
) -> Result<String, IpcError> {
    run_system_fs_state(
        state.inner(),
        "Handled plugin_system_fs_watch_directory IPC request.",
        move |app_state| app_state.plugin_system_fs_watch_directory(&plugin_id, &path),
    )
    .await
}

/// Verifies `permission` for `plugin_id` and executes a non-cancelable `system_fs` closure off-lock.
async fn run_system_fs<T, F>(
    state: &AppState,
    plugin_id: String,
    permission: PluginPermission,
    debug_message: &'static str,
    operation: F,
) -> Result<T, IpcError>
where
    T: Send + 'static,
    F: FnOnce() -> Result<T, IpcError> + Send + 'static,
{
    let app_state = state.clone();
    let result = tauri::async_runtime::spawn_blocking(move || {
        app_state
            .core()
            .require_plugin_host_permission(&plugin_id, permission)?;
        operation()
    })
    .await
    .map_err(|_| IpcError::SystemFsOperationFailed)??;
    commands::log_debug("system_fs", debug_message);
    Ok(result)
}

/// Verifies `permission`, registers a plugin-owned cancelable job lease, and executes `operation`.
async fn run_system_fs_job<T, F>(
    state: &AppState,
    plugin_id: String,
    permission: PluginPermission,
    job_id: Option<String>,
    debug_message: &'static str,
    operation: F,
) -> Result<T, IpcError>
where
    T: Send + 'static,
    F: FnOnce(&AtomicBool) -> Result<T, IpcError> + Send + 'static,
{
    let app_state = state.clone();
    let result = tauri::async_runtime::spawn_blocking(move || {
        let lease =
            app_state.register_verified_system_fs_job(&plugin_id, permission, job_id.as_deref())?;
        operation(lease.cancel_flag())
    })
    .await
    .map_err(|_| IpcError::SystemFsOperationFailed)??;
    commands::log_debug("system_fs", debug_message);
    Ok(result)
}

/// Executes an `AppState`-level `system_fs` closure on Tauri's blocking pool.
async fn run_system_fs_state<T, F>(
    state: &AppState,
    debug_message: &'static str,
    operation: F,
) -> Result<T, IpcError>
where
    T: Send + 'static,
    F: FnOnce(AppState) -> Result<T, IpcError> + Send + 'static,
{
    let app_state = state.clone();
    let result = tauri::async_runtime::spawn_blocking(move || operation(app_state))
        .await
        .map_err(|_| IpcError::SystemFsOperationFailed)??;
    commands::log_debug("system_fs", debug_message);
    Ok(result)
}
