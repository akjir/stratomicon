// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Desktop-only `context.systemFs` Tauri IPC command handlers (`STRAT-PLUGIN 0.3.0`).
//!
//! Every handler verifies explicit hash-pinned plugin host-permission approval under a short
//! [`AppState`] lock before releasing the lock and executing OS filesystem or process operations
//! (running cancelable long operations on Tauri's blocking worker pool).

use stratomicon_core::PluginPermission;
use tauri::{AppHandle, State};

use crate::commands;
use crate::dto::{
    SystemAppInfoDto, SystemDirListingDto, SystemFsBatchOutcomeDto, SystemFsCapabilitiesDto,
    SystemFsCompressOptionsDto, SystemFsDeleteOptionsDto, SystemFsEntryDto, SystemFsListOptionsDto,
    SystemFsRecentsOptionsDto, SystemFsSearchOptionsDto, SystemFsTransferOptionsDto,
    SystemPlaceEntryDto, SystemTrashEntryDto,
};
use crate::ipc::{AppState, IpcError};
use crate::system_fs;

/// Handles the `plugin_system_fs_cancel_job` IPC command (`system_fs:read`).
#[tauri::command]
#[allow(clippy::needless_pass_by_value)]
pub(crate) fn plugin_system_fs_cancel_job(
    plugin_id: &str,
    job_id: &str,
    state: State<'_, AppState>,
) -> Result<bool, IpcError> {
    let cancelled = state.plugin_system_fs_cancel_job(plugin_id, job_id)?;
    commands::log_debug(
        "system_fs",
        "Handled plugin_system_fs_cancel_job IPC request.",
    );
    Ok(cancelled)
}

/// Handles the `plugin_system_fs_compress_entries` IPC command (`system_fs:write`).
#[tauri::command]
#[allow(clippy::needless_pass_by_value)]
pub(crate) async fn plugin_system_fs_compress_entries(
    plugin_id: String,
    paths: Vec<String>,
    target_archive_path: String,
    options: Option<SystemFsCompressOptionsDto>,
    state: State<'_, AppState>,
) -> Result<SystemFsEntryDto, IpcError> {
    state
        .core()
        .require_plugin_host_permission(&plugin_id, PluginPermission::SystemFsWrite)?;
    let opts = options.unwrap_or_default();
    let runtime = state.system_fs_runtime();
    let lease = runtime.register_job(opts.job_id.as_deref())?;
    let result = tauri::async_runtime::spawn_blocking(move || {
        system_fs::compress_entries(&paths, &target_archive_path, &opts, lease.cancel_flag())
    })
    .await
    .map_err(|_| IpcError::SystemFsOperationFailed)??;
    commands::log_debug(
        "system_fs",
        "Handled plugin_system_fs_compress_entries IPC request.",
    );
    Ok(result)
}

/// Handles the `plugin_system_fs_copy_entries` IPC command (`system_fs:write`).
#[tauri::command]
#[allow(clippy::needless_pass_by_value)]
pub(crate) async fn plugin_system_fs_copy_entries(
    plugin_id: String,
    source_paths: Vec<String>,
    target_dir: String,
    options: Option<SystemFsTransferOptionsDto>,
    state: State<'_, AppState>,
) -> Result<Vec<SystemFsBatchOutcomeDto>, IpcError> {
    state
        .core()
        .require_plugin_host_permission(&plugin_id, PluginPermission::SystemFsWrite)?;
    let opts = options.unwrap_or_default();
    let runtime = state.system_fs_runtime();
    let lease = runtime.register_job(opts.job_id.as_deref())?;
    let result = tauri::async_runtime::spawn_blocking(move || {
        system_fs::copy_entries(&source_paths, &target_dir, &opts, lease.cancel_flag())
    })
    .await
    .map_err(|_| IpcError::SystemFsOperationFailed)??;
    commands::log_debug(
        "system_fs",
        "Handled plugin_system_fs_copy_entries IPC request.",
    );
    Ok(result)
}

/// Handles the `plugin_system_fs_create_directory` IPC command (`system_fs:write`).
#[tauri::command]
#[allow(clippy::needless_pass_by_value)]
pub(crate) fn plugin_system_fs_create_directory(
    plugin_id: &str,
    parent_path: &str,
    name: &str,
    state: State<'_, AppState>,
) -> Result<SystemFsEntryDto, IpcError> {
    state
        .core()
        .require_plugin_host_permission(plugin_id, PluginPermission::SystemFsWrite)?;
    let created = system_fs::create_directory(parent_path, name)?;
    commands::log_debug(
        "system_fs",
        "Handled plugin_system_fs_create_directory IPC request.",
    );
    Ok(created)
}

/// Handles the `plugin_system_fs_create_file` IPC command (`system_fs:write`).
#[tauri::command]
#[allow(clippy::needless_pass_by_value)]
pub(crate) fn plugin_system_fs_create_file(
    plugin_id: &str,
    parent_path: &str,
    name: &str,
    state: State<'_, AppState>,
) -> Result<SystemFsEntryDto, IpcError> {
    state
        .core()
        .require_plugin_host_permission(plugin_id, PluginPermission::SystemFsWrite)?;
    let created = system_fs::create_file(parent_path, name)?;
    commands::log_debug(
        "system_fs",
        "Handled plugin_system_fs_create_file IPC request.",
    );
    Ok(created)
}

/// Handles the `plugin_system_fs_delete_permanently` IPC command (`system_fs:write`).
#[tauri::command]
#[allow(clippy::needless_pass_by_value)]
pub(crate) async fn plugin_system_fs_delete_permanently(
    plugin_id: String,
    paths: Vec<String>,
    options: Option<SystemFsDeleteOptionsDto>,
    state: State<'_, AppState>,
) -> Result<(), IpcError> {
    state
        .core()
        .require_plugin_host_permission(&plugin_id, PluginPermission::SystemFsWrite)?;
    let opts = options.unwrap_or_default();
    let runtime = state.system_fs_runtime();
    let lease = runtime.register_job(opts.job_id.as_deref())?;
    tauri::async_runtime::spawn_blocking(move || {
        system_fs::delete_permanently(&paths, lease.cancel_flag())
    })
    .await
    .map_err(|_| IpcError::SystemFsOperationFailed)??;
    commands::log_debug(
        "system_fs",
        "Handled plugin_system_fs_delete_permanently IPC request.",
    );
    Ok(())
}

/// Handles the `plugin_system_fs_empty_trash` IPC command (`system_fs:trash`).
#[tauri::command]
#[allow(clippy::needless_pass_by_value)]
pub(crate) fn plugin_system_fs_empty_trash(
    plugin_id: &str,
    state: State<'_, AppState>,
) -> Result<(), IpcError> {
    state
        .core()
        .require_plugin_host_permission(plugin_id, PluginPermission::SystemFsTrash)?;
    system_fs::empty_trash()?;
    commands::log_debug(
        "system_fs",
        "Handled plugin_system_fs_empty_trash IPC request.",
    );
    Ok(())
}

/// Handles the `plugin_system_fs_get_capabilities` IPC command without throwing on unapproved permissions.
#[tauri::command]
#[allow(clippy::needless_pass_by_value)]
pub(crate) fn plugin_system_fs_get_capabilities(
    plugin_id: &str,
    state: State<'_, AppState>,
) -> Result<SystemFsCapabilitiesDto, IpcError> {
    let capabilities = state.plugin_system_fs_capabilities(plugin_id)?;
    commands::log_debug(
        "system_fs",
        "Handled plugin_system_fs_get_capabilities IPC request.",
    );
    Ok(capabilities)
}

/// Handles the `plugin_system_fs_list_directory` IPC command (`system_fs:read`).
#[tauri::command]
#[allow(clippy::needless_pass_by_value)]
pub(crate) fn plugin_system_fs_list_directory(
    plugin_id: &str,
    path: &str,
    options: Option<SystemFsListOptionsDto>,
    state: State<'_, AppState>,
) -> Result<SystemDirListingDto, IpcError> {
    state
        .core()
        .require_plugin_host_permission(plugin_id, PluginPermission::SystemFsRead)?;
    let include_hidden = options.is_some_and(|opts| opts.include_hidden);
    let listing = system_fs::list_directory(path, include_hidden)?;
    commands::log_debug(
        "system_fs",
        "Handled plugin_system_fs_list_directory IPC request.",
    );
    Ok(listing)
}

/// Handles the `plugin_system_fs_list_open_with_apps` IPC command (`os:launch`).
#[tauri::command]
#[allow(clippy::needless_pass_by_value)]
pub(crate) fn plugin_system_fs_list_open_with_apps(
    plugin_id: &str,
    path: &str,
    state: State<'_, AppState>,
) -> Result<Vec<SystemAppInfoDto>, IpcError> {
    state
        .core()
        .require_plugin_host_permission(plugin_id, PluginPermission::OsLaunch)?;
    let apps = system_fs::list_open_with_apps(path)?;
    commands::log_debug(
        "system_fs",
        "Handled plugin_system_fs_list_open_with_apps IPC request.",
    );
    Ok(apps)
}

/// Handles the `plugin_system_fs_list_places` IPC command (`system_fs:read`).
#[tauri::command]
#[allow(clippy::needless_pass_by_value)]
pub(crate) fn plugin_system_fs_list_places(
    plugin_id: &str,
    state: State<'_, AppState>,
) -> Result<Vec<SystemPlaceEntryDto>, IpcError> {
    state
        .core()
        .require_plugin_host_permission(plugin_id, PluginPermission::SystemFsRead)?;
    let places = system_fs::list_places()?;
    commands::log_debug(
        "system_fs",
        "Handled plugin_system_fs_list_places IPC request.",
    );
    Ok(places)
}

/// Handles the `plugin_system_fs_list_recents` IPC command (`system_fs:read`).
#[tauri::command]
#[allow(clippy::needless_pass_by_value)]
pub(crate) fn plugin_system_fs_list_recents(
    plugin_id: &str,
    options: Option<SystemFsRecentsOptionsDto>,
    state: State<'_, AppState>,
) -> Result<Vec<SystemFsEntryDto>, IpcError> {
    state
        .core()
        .require_plugin_host_permission(plugin_id, PluginPermission::SystemFsRead)?;
    let limit = options.and_then(|opts| opts.limit);
    let recents = system_fs::list_recents(limit)?;
    commands::log_debug(
        "system_fs",
        "Handled plugin_system_fs_list_recents IPC request.",
    );
    Ok(recents)
}

/// Handles the `plugin_system_fs_list_trash` IPC command (`system_fs:trash`).
#[tauri::command]
#[allow(clippy::needless_pass_by_value)]
pub(crate) fn plugin_system_fs_list_trash(
    plugin_id: &str,
    state: State<'_, AppState>,
) -> Result<Vec<SystemTrashEntryDto>, IpcError> {
    state
        .core()
        .require_plugin_host_permission(plugin_id, PluginPermission::SystemFsTrash)?;
    let entries = system_fs::list_trash()?;
    commands::log_debug(
        "system_fs",
        "Handled plugin_system_fs_list_trash IPC request.",
    );
    Ok(entries)
}

/// Handles the `plugin_system_fs_move_entries` IPC command (`system_fs:write`).
#[tauri::command]
#[allow(clippy::needless_pass_by_value)]
pub(crate) async fn plugin_system_fs_move_entries(
    plugin_id: String,
    source_paths: Vec<String>,
    target_dir: String,
    options: Option<SystemFsTransferOptionsDto>,
    state: State<'_, AppState>,
) -> Result<Vec<SystemFsBatchOutcomeDto>, IpcError> {
    state
        .core()
        .require_plugin_host_permission(&plugin_id, PluginPermission::SystemFsWrite)?;
    let opts = options.unwrap_or_default();
    let runtime = state.system_fs_runtime();
    let lease = runtime.register_job(opts.job_id.as_deref())?;
    let result = tauri::async_runtime::spawn_blocking(move || {
        system_fs::move_entries(&source_paths, &target_dir, &opts, lease.cancel_flag())
    })
    .await
    .map_err(|_| IpcError::SystemFsOperationFailed)??;
    commands::log_debug(
        "system_fs",
        "Handled plugin_system_fs_move_entries IPC request.",
    );
    Ok(result)
}

/// Handles the `plugin_system_fs_open_terminal` IPC command (`os:launch`).
#[tauri::command]
#[allow(clippy::needless_pass_by_value)]
pub(crate) fn plugin_system_fs_open_terminal(
    plugin_id: &str,
    directory_path: &str,
    state: State<'_, AppState>,
) -> Result<(), IpcError> {
    state
        .core()
        .require_plugin_host_permission(plugin_id, PluginPermission::OsLaunch)?;
    system_fs::open_terminal(directory_path)?;
    commands::log_debug(
        "system_fs",
        "Handled plugin_system_fs_open_terminal IPC request.",
    );
    Ok(())
}

/// Handles the `plugin_system_fs_open_with_app` IPC command (`os:launch`).
#[tauri::command]
#[allow(clippy::needless_pass_by_value)]
pub(crate) fn plugin_system_fs_open_with_app(
    plugin_id: &str,
    path: &str,
    app_id: Option<String>,
    app_handle: AppHandle,
    state: State<'_, AppState>,
) -> Result<(), IpcError> {
    state
        .core()
        .require_plugin_host_permission(plugin_id, PluginPermission::OsLaunch)?;
    system_fs::open_with_app(path, app_id.as_deref(), &app_handle)?;
    commands::log_debug(
        "system_fs",
        "Handled plugin_system_fs_open_with_app IPC request.",
    );
    Ok(())
}

/// Handles the `plugin_system_fs_rename_entry` IPC command (`system_fs:write`).
#[tauri::command]
#[allow(clippy::needless_pass_by_value)]
pub(crate) fn plugin_system_fs_rename_entry(
    plugin_id: &str,
    path: &str,
    new_name: &str,
    state: State<'_, AppState>,
) -> Result<SystemFsEntryDto, IpcError> {
    state
        .core()
        .require_plugin_host_permission(plugin_id, PluginPermission::SystemFsWrite)?;
    let renamed = system_fs::rename_entry(path, new_name)?;
    commands::log_debug(
        "system_fs",
        "Handled plugin_system_fs_rename_entry IPC request.",
    );
    Ok(renamed)
}

/// Handles the `plugin_system_fs_restore_trash_entries` IPC command (`system_fs:trash`).
#[tauri::command]
#[allow(clippy::needless_pass_by_value)]
pub(crate) fn plugin_system_fs_restore_trash_entries(
    plugin_id: &str,
    ids: Vec<String>,
    state: State<'_, AppState>,
) -> Result<(), IpcError> {
    state
        .core()
        .require_plugin_host_permission(plugin_id, PluginPermission::SystemFsTrash)?;
    system_fs::restore_trash_entries(&ids)?;
    commands::log_debug(
        "system_fs",
        "Handled plugin_system_fs_restore_trash_entries IPC request.",
    );
    Ok(())
}

/// Handles the `plugin_system_fs_search_directory` IPC command (`system_fs:read`).
#[tauri::command]
#[allow(clippy::needless_pass_by_value)]
pub(crate) async fn plugin_system_fs_search_directory(
    plugin_id: String,
    root_path: String,
    options: Option<SystemFsSearchOptionsDto>,
    state: State<'_, AppState>,
) -> Result<Vec<SystemFsEntryDto>, IpcError> {
    state
        .core()
        .require_plugin_host_permission(&plugin_id, PluginPermission::SystemFsRead)?;
    let opts = options.unwrap_or_default();
    let runtime = state.system_fs_runtime();
    let lease = runtime.register_job(opts.job_id.as_deref())?;
    let result = tauri::async_runtime::spawn_blocking(move || {
        system_fs::search_directory(&root_path, &opts, lease.cancel_flag())
    })
    .await
    .map_err(|_| IpcError::SystemFsOperationFailed)??;
    commands::log_debug(
        "system_fs",
        "Handled plugin_system_fs_search_directory IPC request.",
    );
    Ok(result)
}

/// Handles the `plugin_system_fs_set_executable` IPC command (`system_fs:write`).
#[tauri::command]
#[allow(clippy::needless_pass_by_value)]
pub(crate) fn plugin_system_fs_set_executable(
    plugin_id: &str,
    path: &str,
    executable: bool,
    state: State<'_, AppState>,
) -> Result<SystemFsEntryDto, IpcError> {
    state
        .core()
        .require_plugin_host_permission(plugin_id, PluginPermission::SystemFsWrite)?;
    let updated = system_fs::set_executable(path, executable)?;
    commands::log_debug(
        "system_fs",
        "Handled plugin_system_fs_set_executable IPC request.",
    );
    Ok(updated)
}

/// Handles the `plugin_system_fs_stat_path` IPC command (`system_fs:read`).
#[tauri::command]
#[allow(clippy::needless_pass_by_value)]
pub(crate) fn plugin_system_fs_stat_path(
    plugin_id: &str,
    path: &str,
    state: State<'_, AppState>,
) -> Result<SystemFsEntryDto, IpcError> {
    state
        .core()
        .require_plugin_host_permission(plugin_id, PluginPermission::SystemFsRead)?;
    let entry = system_fs::stat_path(path)?;
    commands::log_debug(
        "system_fs",
        "Handled plugin_system_fs_stat_path IPC request.",
    );
    Ok(entry)
}

/// Handles the `plugin_system_fs_trash_entries` IPC command (`system_fs:trash`).
#[tauri::command]
#[allow(clippy::needless_pass_by_value)]
pub(crate) fn plugin_system_fs_trash_entries(
    plugin_id: &str,
    paths: Vec<String>,
    state: State<'_, AppState>,
) -> Result<(), IpcError> {
    state
        .core()
        .require_plugin_host_permission(plugin_id, PluginPermission::SystemFsTrash)?;
    system_fs::trash_entries(&paths)?;
    commands::log_debug(
        "system_fs",
        "Handled plugin_system_fs_trash_entries IPC request.",
    );
    Ok(())
}

/// Handles the `plugin_system_fs_unwatch_directory` IPC command (`system_fs:read`).
#[tauri::command]
#[allow(clippy::needless_pass_by_value)]
pub(crate) fn plugin_system_fs_unwatch_directory(
    plugin_id: &str,
    watch_id: &str,
    state: State<'_, AppState>,
) -> Result<bool, IpcError> {
    let removed = state.plugin_system_fs_unwatch_directory(plugin_id, watch_id)?;
    commands::log_debug(
        "system_fs",
        "Handled plugin_system_fs_unwatch_directory IPC request.",
    );
    Ok(removed)
}

/// Handles the `plugin_system_fs_watch_directory` IPC command (`system_fs:read`).
#[tauri::command]
#[allow(clippy::needless_pass_by_value)]
pub(crate) fn plugin_system_fs_watch_directory(
    plugin_id: &str,
    path: &str,
    state: State<'_, AppState>,
) -> Result<String, IpcError> {
    let watch_id = state.plugin_system_fs_watch_directory(plugin_id, path)?;
    commands::log_debug(
        "system_fs",
        "Handled plugin_system_fs_watch_directory IPC request.",
    );
    Ok(watch_id)
}
