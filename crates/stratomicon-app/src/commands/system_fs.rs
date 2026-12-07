// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Desktop-only `context.systemFs` Tauri IPC command handlers (`STRAT-PLUGIN 0.3.0`).
//!
//! Every handler verifies explicit hash-pinned plugin host-permission approval off the UI thread
//! under a short [`AppState`] lock before releasing the lock and executing OS filesystem, Trash,
//! watcher, or process operations on Tauri's blocking worker pool.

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
pub(crate) async fn plugin_system_fs_cancel_job(
    plugin_id: String,
    job_id: String,
    state: State<'_, AppState>,
) -> Result<bool, IpcError> {
    let app_state = state.inner().clone();
    let cancelled = tauri::async_runtime::spawn_blocking(move || {
        app_state.plugin_system_fs_cancel_job(&plugin_id, &job_id)
    })
    .await
    .map_err(|_| IpcError::SystemFsOperationFailed)??;
    commands::log_debug(
        "system_fs",
        "Handled plugin_system_fs_cancel_job IPC request.",
    );
    Ok(cancelled)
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
    let app_state = state.inner().clone();
    let compress_options = options.unwrap_or_default();
    let result = tauri::async_runtime::spawn_blocking(move || {
        app_state
            .core()
            .require_plugin_host_permission(&plugin_id, PluginPermission::SystemFsWrite)?;
        let runtime = app_state.system_fs_runtime();
        let lease = runtime.register_job(compress_options.job_id.as_deref())?;
        system_fs::compress_entries(
            &paths,
            &target_archive_path,
            &compress_options,
            lease.cancel_flag(),
        )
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
pub(crate) async fn plugin_system_fs_copy_entries(
    plugin_id: String,
    source_paths: Vec<String>,
    target_dir: String,
    options: Option<SystemFsTransferOptionsDto>,
    state: State<'_, AppState>,
) -> Result<Vec<SystemFsBatchOutcomeDto>, IpcError> {
    let app_state = state.inner().clone();
    let transfer_options = options.unwrap_or_default();
    let result = tauri::async_runtime::spawn_blocking(move || {
        app_state
            .core()
            .require_plugin_host_permission(&plugin_id, PluginPermission::SystemFsWrite)?;
        let runtime = app_state.system_fs_runtime();
        let lease = runtime.register_job(transfer_options.job_id.as_deref())?;
        system_fs::copy_entries(
            &source_paths,
            &target_dir,
            &transfer_options,
            lease.cancel_flag(),
        )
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
pub(crate) async fn plugin_system_fs_create_directory(
    plugin_id: String,
    parent_path: String,
    name: String,
    state: State<'_, AppState>,
) -> Result<SystemFsEntryDto, IpcError> {
    let app_state = state.inner().clone();
    let created = tauri::async_runtime::spawn_blocking(move || {
        app_state
            .core()
            .require_plugin_host_permission(&plugin_id, PluginPermission::SystemFsWrite)?;
        system_fs::create_directory(&parent_path, &name)
    })
    .await
    .map_err(|_| IpcError::SystemFsOperationFailed)??;
    commands::log_debug(
        "system_fs",
        "Handled plugin_system_fs_create_directory IPC request.",
    );
    Ok(created)
}

/// Handles the `plugin_system_fs_create_file` IPC command (`system_fs:write`).
#[tauri::command]
pub(crate) async fn plugin_system_fs_create_file(
    plugin_id: String,
    parent_path: String,
    name: String,
    state: State<'_, AppState>,
) -> Result<SystemFsEntryDto, IpcError> {
    let app_state = state.inner().clone();
    let created = tauri::async_runtime::spawn_blocking(move || {
        app_state
            .core()
            .require_plugin_host_permission(&plugin_id, PluginPermission::SystemFsWrite)?;
        system_fs::create_file(&parent_path, &name)
    })
    .await
    .map_err(|_| IpcError::SystemFsOperationFailed)??;
    commands::log_debug(
        "system_fs",
        "Handled plugin_system_fs_create_file IPC request.",
    );
    Ok(created)
}

/// Handles the `plugin_system_fs_delete_permanently` IPC command (`system_fs:write`).
#[tauri::command]
pub(crate) async fn plugin_system_fs_delete_permanently(
    plugin_id: String,
    paths: Vec<String>,
    options: Option<SystemFsDeleteOptionsDto>,
    state: State<'_, AppState>,
) -> Result<(), IpcError> {
    let app_state = state.inner().clone();
    let delete_options = options.unwrap_or_default();
    tauri::async_runtime::spawn_blocking(move || {
        app_state
            .core()
            .require_plugin_host_permission(&plugin_id, PluginPermission::SystemFsWrite)?;
        let runtime = app_state.system_fs_runtime();
        let lease = runtime.register_job(delete_options.job_id.as_deref())?;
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
pub(crate) async fn plugin_system_fs_empty_trash(
    plugin_id: String,
    state: State<'_, AppState>,
) -> Result<(), IpcError> {
    let app_state = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        app_state
            .core()
            .require_plugin_host_permission(&plugin_id, PluginPermission::SystemFsTrash)?;
        system_fs::empty_trash()
    })
    .await
    .map_err(|_| IpcError::SystemFsOperationFailed)??;
    commands::log_debug(
        "system_fs",
        "Handled plugin_system_fs_empty_trash IPC request.",
    );
    Ok(())
}

/// Handles the `plugin_system_fs_get_capabilities` IPC command without throwing on unapproved permissions.
#[tauri::command]
pub(crate) async fn plugin_system_fs_get_capabilities(
    plugin_id: String,
    state: State<'_, AppState>,
) -> Result<SystemFsCapabilitiesDto, IpcError> {
    let app_state = state.inner().clone();
    let capabilities = tauri::async_runtime::spawn_blocking(move || {
        app_state.plugin_system_fs_capabilities(&plugin_id)
    })
    .await
    .map_err(|_| IpcError::SystemFsOperationFailed)??;
    commands::log_debug(
        "system_fs",
        "Handled plugin_system_fs_get_capabilities IPC request.",
    );
    Ok(capabilities)
}

/// Handles the `plugin_system_fs_list_directory` IPC command (`system_fs:read`).
#[tauri::command]
pub(crate) async fn plugin_system_fs_list_directory(
    plugin_id: String,
    path: String,
    options: Option<SystemFsListOptionsDto>,
    state: State<'_, AppState>,
) -> Result<SystemDirListingDto, IpcError> {
    let app_state = state.inner().clone();
    let include_hidden = options.is_some_and(|list_options| list_options.include_hidden);
    let listing = tauri::async_runtime::spawn_blocking(move || {
        app_state
            .core()
            .require_plugin_host_permission(&plugin_id, PluginPermission::SystemFsRead)?;
        system_fs::list_directory(&path, include_hidden)
    })
    .await
    .map_err(|_| IpcError::SystemFsOperationFailed)??;
    commands::log_debug(
        "system_fs",
        "Handled plugin_system_fs_list_directory IPC request.",
    );
    Ok(listing)
}

/// Handles the `plugin_system_fs_list_open_with_apps` IPC command (`os:launch`).
#[tauri::command]
pub(crate) async fn plugin_system_fs_list_open_with_apps(
    plugin_id: String,
    path: String,
    state: State<'_, AppState>,
) -> Result<Vec<SystemAppInfoDto>, IpcError> {
    let app_state = state.inner().clone();
    let apps = tauri::async_runtime::spawn_blocking(move || {
        app_state
            .core()
            .require_plugin_host_permission(&plugin_id, PluginPermission::OsLaunch)?;
        system_fs::list_open_with_apps(&path)
    })
    .await
    .map_err(|_| IpcError::SystemFsOperationFailed)??;
    commands::log_debug(
        "system_fs",
        "Handled plugin_system_fs_list_open_with_apps IPC request.",
    );
    Ok(apps)
}

/// Handles the `plugin_system_fs_list_places` IPC command (`system_fs:read`).
#[tauri::command]
pub(crate) async fn plugin_system_fs_list_places(
    plugin_id: String,
    state: State<'_, AppState>,
) -> Result<Vec<SystemPlaceEntryDto>, IpcError> {
    let app_state = state.inner().clone();
    let places = tauri::async_runtime::spawn_blocking(move || {
        app_state
            .core()
            .require_plugin_host_permission(&plugin_id, PluginPermission::SystemFsRead)?;
        system_fs::list_places()
    })
    .await
    .map_err(|_| IpcError::SystemFsOperationFailed)??;
    commands::log_debug(
        "system_fs",
        "Handled plugin_system_fs_list_places IPC request.",
    );
    Ok(places)
}

/// Handles the `plugin_system_fs_list_recents` IPC command (`system_fs:read`).
#[tauri::command]
pub(crate) async fn plugin_system_fs_list_recents(
    plugin_id: String,
    options: Option<SystemFsRecentsOptionsDto>,
    state: State<'_, AppState>,
) -> Result<Vec<SystemFsEntryDto>, IpcError> {
    let app_state = state.inner().clone();
    let limit = options.and_then(|recents_options| recents_options.limit);
    let recents = tauri::async_runtime::spawn_blocking(move || {
        app_state
            .core()
            .require_plugin_host_permission(&plugin_id, PluginPermission::SystemFsRead)?;
        system_fs::list_recents(limit)
    })
    .await
    .map_err(|_| IpcError::SystemFsOperationFailed)??;
    commands::log_debug(
        "system_fs",
        "Handled plugin_system_fs_list_recents IPC request.",
    );
    Ok(recents)
}

/// Handles the `plugin_system_fs_list_trash` IPC command (`system_fs:trash`).
#[tauri::command]
pub(crate) async fn plugin_system_fs_list_trash(
    plugin_id: String,
    state: State<'_, AppState>,
) -> Result<Vec<SystemTrashEntryDto>, IpcError> {
    let app_state = state.inner().clone();
    let entries = tauri::async_runtime::spawn_blocking(move || {
        app_state
            .core()
            .require_plugin_host_permission(&plugin_id, PluginPermission::SystemFsTrash)?;
        system_fs::list_trash()
    })
    .await
    .map_err(|_| IpcError::SystemFsOperationFailed)??;
    commands::log_debug(
        "system_fs",
        "Handled plugin_system_fs_list_trash IPC request.",
    );
    Ok(entries)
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
    let app_state = state.inner().clone();
    let transfer_options = options.unwrap_or_default();
    let result = tauri::async_runtime::spawn_blocking(move || {
        app_state
            .core()
            .require_plugin_host_permission(&plugin_id, PluginPermission::SystemFsWrite)?;
        let runtime = app_state.system_fs_runtime();
        let lease = runtime.register_job(transfer_options.job_id.as_deref())?;
        system_fs::move_entries(
            &source_paths,
            &target_dir,
            &transfer_options,
            lease.cancel_flag(),
        )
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
pub(crate) async fn plugin_system_fs_open_terminal(
    plugin_id: String,
    directory_path: String,
    state: State<'_, AppState>,
) -> Result<(), IpcError> {
    let app_state = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        app_state
            .core()
            .require_plugin_host_permission(&plugin_id, PluginPermission::OsLaunch)?;
        system_fs::open_terminal(&directory_path)
    })
    .await
    .map_err(|_| IpcError::SystemFsOperationFailed)??;
    commands::log_debug(
        "system_fs",
        "Handled plugin_system_fs_open_terminal IPC request.",
    );
    Ok(())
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
    let app_state = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        app_state
            .core()
            .require_plugin_host_permission(&plugin_id, PluginPermission::OsLaunch)?;
        system_fs::open_with_app(&path, app_id.as_deref(), &app_handle)
    })
    .await
    .map_err(|_| IpcError::SystemFsOperationFailed)??;
    commands::log_debug(
        "system_fs",
        "Handled plugin_system_fs_open_with_app IPC request.",
    );
    Ok(())
}

/// Handles the `plugin_system_fs_rename_entry` IPC command (`system_fs:write`).
#[tauri::command]
pub(crate) async fn plugin_system_fs_rename_entry(
    plugin_id: String,
    path: String,
    new_name: String,
    state: State<'_, AppState>,
) -> Result<SystemFsEntryDto, IpcError> {
    let app_state = state.inner().clone();
    let renamed = tauri::async_runtime::spawn_blocking(move || {
        app_state
            .core()
            .require_plugin_host_permission(&plugin_id, PluginPermission::SystemFsWrite)?;
        system_fs::rename_entry(&path, &new_name)
    })
    .await
    .map_err(|_| IpcError::SystemFsOperationFailed)??;
    commands::log_debug(
        "system_fs",
        "Handled plugin_system_fs_rename_entry IPC request.",
    );
    Ok(renamed)
}

/// Handles the `plugin_system_fs_restore_trash_entries` IPC command (`system_fs:trash`).
#[tauri::command]
pub(crate) async fn plugin_system_fs_restore_trash_entries(
    plugin_id: String,
    ids: Vec<String>,
    state: State<'_, AppState>,
) -> Result<(), IpcError> {
    let app_state = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        app_state
            .core()
            .require_plugin_host_permission(&plugin_id, PluginPermission::SystemFsTrash)?;
        system_fs::restore_trash_entries(&ids)
    })
    .await
    .map_err(|_| IpcError::SystemFsOperationFailed)??;
    commands::log_debug(
        "system_fs",
        "Handled plugin_system_fs_restore_trash_entries IPC request.",
    );
    Ok(())
}

/// Handles the `plugin_system_fs_search_directory` IPC command (`system_fs:read`).
#[tauri::command]
pub(crate) async fn plugin_system_fs_search_directory(
    plugin_id: String,
    root_path: String,
    options: Option<SystemFsSearchOptionsDto>,
    state: State<'_, AppState>,
) -> Result<Vec<SystemFsEntryDto>, IpcError> {
    let app_state = state.inner().clone();
    let search_options = options.unwrap_or_default();
    let result = tauri::async_runtime::spawn_blocking(move || {
        app_state
            .core()
            .require_plugin_host_permission(&plugin_id, PluginPermission::SystemFsRead)?;
        let runtime = app_state.system_fs_runtime();
        let lease = runtime.register_job(search_options.job_id.as_deref())?;
        system_fs::search_directory(&root_path, &search_options, lease.cancel_flag())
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
pub(crate) async fn plugin_system_fs_set_executable(
    plugin_id: String,
    path: String,
    executable: bool,
    state: State<'_, AppState>,
) -> Result<SystemFsEntryDto, IpcError> {
    let app_state = state.inner().clone();
    let updated = tauri::async_runtime::spawn_blocking(move || {
        app_state
            .core()
            .require_plugin_host_permission(&plugin_id, PluginPermission::SystemFsWrite)?;
        system_fs::set_executable(&path, executable)
    })
    .await
    .map_err(|_| IpcError::SystemFsOperationFailed)??;
    commands::log_debug(
        "system_fs",
        "Handled plugin_system_fs_set_executable IPC request.",
    );
    Ok(updated)
}

/// Handles the `plugin_system_fs_stat_path` IPC command (`system_fs:read`).
#[tauri::command]
pub(crate) async fn plugin_system_fs_stat_path(
    plugin_id: String,
    path: String,
    state: State<'_, AppState>,
) -> Result<SystemFsEntryDto, IpcError> {
    let app_state = state.inner().clone();
    let entry = tauri::async_runtime::spawn_blocking(move || {
        app_state
            .core()
            .require_plugin_host_permission(&plugin_id, PluginPermission::SystemFsRead)?;
        system_fs::stat_path(&path)
    })
    .await
    .map_err(|_| IpcError::SystemFsOperationFailed)??;
    commands::log_debug(
        "system_fs",
        "Handled plugin_system_fs_stat_path IPC request.",
    );
    Ok(entry)
}

/// Handles the `plugin_system_fs_trash_entries` IPC command (`system_fs:trash`).
#[tauri::command]
pub(crate) async fn plugin_system_fs_trash_entries(
    plugin_id: String,
    paths: Vec<String>,
    state: State<'_, AppState>,
) -> Result<(), IpcError> {
    let app_state = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        app_state
            .core()
            .require_plugin_host_permission(&plugin_id, PluginPermission::SystemFsTrash)?;
        system_fs::trash_entries(&paths)
    })
    .await
    .map_err(|_| IpcError::SystemFsOperationFailed)??;
    commands::log_debug(
        "system_fs",
        "Handled plugin_system_fs_trash_entries IPC request.",
    );
    Ok(())
}

/// Handles the `plugin_system_fs_unwatch_directory` IPC command (`system_fs:read`).
#[tauri::command]
pub(crate) async fn plugin_system_fs_unwatch_directory(
    plugin_id: String,
    watch_id: String,
    state: State<'_, AppState>,
) -> Result<bool, IpcError> {
    let app_state = state.inner().clone();
    let removed = tauri::async_runtime::spawn_blocking(move || {
        app_state.plugin_system_fs_unwatch_directory(&plugin_id, &watch_id)
    })
    .await
    .map_err(|_| IpcError::SystemFsOperationFailed)??;
    commands::log_debug(
        "system_fs",
        "Handled plugin_system_fs_unwatch_directory IPC request.",
    );
    Ok(removed)
}

/// Handles the `plugin_system_fs_watch_directory` IPC command (`system_fs:read`).
#[tauri::command]
pub(crate) async fn plugin_system_fs_watch_directory(
    plugin_id: String,
    path: String,
    state: State<'_, AppState>,
) -> Result<String, IpcError> {
    let app_state = state.inner().clone();
    let watch_id = tauri::async_runtime::spawn_blocking(move || {
        app_state.plugin_system_fs_watch_directory(&plugin_id, &path)
    })
    .await
    .map_err(|_| IpcError::SystemFsOperationFailed)??;
    commands::log_debug(
        "system_fs",
        "Handled plugin_system_fs_watch_directory IPC request.",
    );
    Ok(watch_id)
}
