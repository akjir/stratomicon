// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Non-`.nom` vault file routing, raw asset access, file handler preferences, and sync rules HTTP routes.

use std::borrow::Cow;

use axum::extract::State;
use axum::http::{HeaderMap, Method, Uri};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use serde::Deserialize;
use stratomicon_protocol::{VaultFileFilterDto, VaultFileTagFilterDto};

use crate::error::ServerError;
use crate::security;
use crate::state::{run_blocking, ServerState};

use super::binary;
use super::middleware::{
    self, BoundedBinaryJson, BoundedJson, BoundedOptionalJson, RelativePathBody,
};

/// Request wrapper for `POST /api/files/copy`.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct CopyVaultFileBody {
    source_relative_path: String,
    target_relative_path: String,
}

/// Request wrapper for `POST /api/files/create-binary`.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct CreateBinaryVaultFileBody {
    bytes_base64: String,
    relative_path: String,
}

/// Request wrapper for `POST /api/files/create-raw-text`.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct CreateRawTextBody {
    #[serde(default)]
    content: String,
    relative_path: String,
}

/// Request wrapper for `POST /api/files/delete`.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct DeleteVaultFileBody {
    #[serde(default)]
    expected_revision: Option<String>,
    relative_path: String,
}

/// Request wrapper for `POST /api/files/page`.
#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ListVaultFilesBody {
    #[serde(default)]
    filter: Option<VaultFileFilterDto>,
}

/// Request wrapper for `POST /api/files/move`.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct MoveVaultFileBody {
    #[serde(default)]
    expected_revision: Option<String>,
    new_relative_path: String,
    old_relative_path: String,
}

/// Request wrapper for `POST /api/files/open`.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct OpenVaultFileBody {
    mime_type: Option<String>,
    relative_path: String,
}

/// Request wrapper for `POST /api/plugins/files/copy`.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PluginCopyVaultFileBody {
    plugin_id: String,
    source_relative_path: String,
    target_relative_path: String,
}

/// Request wrapper for `POST /api/plugins/files/create-binary`.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PluginCreateBinaryVaultFileBody {
    bytes_base64: String,
    plugin_id: String,
    relative_path: String,
}

/// Request wrapper for `POST /api/plugins/files/create-raw-text`.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PluginCreateRawTextBody {
    #[serde(default)]
    content: String,
    plugin_id: String,
    relative_path: String,
}

/// Request wrapper for `POST /api/plugins/files/delete`.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PluginDeleteVaultFileBody {
    #[serde(default)]
    expected_revision: Option<String>,
    plugin_id: String,
    relative_path: String,
}

/// Request wrapper for `POST /api/plugins/files/move`.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PluginMoveVaultFileBody {
    #[serde(default)]
    expected_revision: Option<String>,
    new_relative_path: String,
    old_relative_path: String,
    plugin_id: String,
}

/// Request wrapper for `POST /api/plugins/files/read-base64`.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PluginReadFileBody {
    plugin_id: String,
    relative_path: String,
}

/// Request wrapper for `POST /api/plugins/files/save-raw-text`.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PluginSaveRawTextBody {
    content: String,
    expected_revision: String,
    plugin_id: String,
    relative_path: String,
}

/// Request wrapper for `POST /api/files/save-raw-text`.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SaveRawTextBody {
    content: String,
    expected_revision: String,
    relative_path: String,
}

/// Request wrapper for `POST /api/file-handlers/set`.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SetFileHandlerBody {
    extension: String,
    handler: String,
}

/// Request wrapper for `POST /api/link-handlers/set`.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SetLinkHandlerBody {
    handler: String,
    target: String,
}

/// Request wrapper for `POST /api/files/tags/batch-update`.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct BatchUpdateVaultFileTagsBody {
    #[serde(default)]
    add_tags: Vec<String>,
    relative_paths: Vec<String>,
    #[serde(default)]
    remove_tags: Vec<String>,
}

/// Request wrapper for `POST /api/files/tags/list`.
#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ListVaultFileTagsBody {
    #[serde(default)]
    filter: Option<VaultFileTagFilterDto>,
}

/// Request wrapper for `POST /api/files/tags/set`.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SetVaultFileTagsBody {
    relative_path: String,
    tags: Vec<String>,
}

/// Request wrapper for `POST /api/plugins/files/tags/batch-update`.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PluginBatchUpdateVaultFileTagsBody {
    #[serde(default)]
    add_tags: Vec<String>,
    plugin_id: String,
    relative_paths: Vec<String>,
    #[serde(default)]
    remove_tags: Vec<String>,
}

/// Request wrapper for `POST /api/plugins/files/tags/get`.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PluginGetVaultFileTagsBody {
    plugin_id: String,
    relative_path: String,
}

/// Request wrapper for `POST /api/plugins/files/tags/list`.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PluginListVaultFileTagsBody {
    #[serde(default)]
    filter: Option<VaultFileTagFilterDto>,
    plugin_id: String,
}

/// Request wrapper for `POST /api/plugins/files/tags/set`.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PluginSetVaultFileTagsBody {
    plugin_id: String,
    relative_path: String,
    tags: Vec<String>,
}

/// Request wrapper for `POST /api/plugins/sync-rules`.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SyncRulesBody {
    plugin_id: Option<String>,
    relative_path: String,
}

/// Builds the sub-router for non-`.nom` vault file, file handler, and sync rule HTTP endpoints.
pub(super) fn router() -> Router<ServerState> {
    Router::new()
        .route("/api/files", get(handle_list_vault_files))
        .route("/api/files/page", post(handle_list_vault_files_page))
        .route("/api/file-handlers", get(handle_list_file_handlers))
        .route("/api/file-handlers/set", post(handle_set_file_handler))
        .route("/api/link-handlers", get(handle_list_link_handlers))
        .route("/api/link-handlers/set", post(handle_set_link_handler))
        .route("/api/files/copy", post(handle_copy_vault_file))
        .route(
            "/api/files/create-binary",
            post(handle_create_binary_vault_file),
        )
        .route("/api/files/create-raw-text", post(handle_create_raw_text))
        .route("/api/files/delete", post(handle_delete_vault_file))
        .route("/api/files/move", post(handle_move_vault_file))
        .route("/api/files/open", post(handle_open_vault_file))
        .route("/api/files/probe-media", post(handle_probe_vault_media))
        .route("/api/files/reveal", post(handle_reveal_file_in_explorer))
        .route("/api/files/save-raw-text", post(handle_save_raw_text))
        .route(
            "/api/files/read-base64",
            post(handle_read_vault_file_base64),
        )
        .route(
            "/api/files/open-externally",
            post(handle_open_file_externally),
        )
        .route(
            "/api/files/raw/{*relative_path}",
            get(handle_raw_vault_file),
        )
        .route("/api/files/tags/get", post(handle_get_vault_file_tags))
        .route("/api/files/tags/list", post(handle_list_vault_file_tags))
        .route("/api/files/tags/set", post(handle_set_vault_file_tags))
        .route(
            "/api/files/tags/batch-update",
            post(handle_batch_update_vault_file_tags),
        )
        .route(
            "/api/plugins/files/copy",
            post(handle_plugin_copy_vault_file),
        )
        .route(
            "/api/plugins/files/create-binary",
            post(handle_plugin_create_binary_vault_file),
        )
        .route(
            "/api/plugins/files/create-raw-text",
            post(handle_plugin_create_raw_text),
        )
        .route(
            "/api/plugins/files/delete",
            post(handle_plugin_delete_vault_file),
        )
        .route(
            "/api/plugins/files/move",
            post(handle_plugin_move_vault_file),
        )
        .route(
            "/api/plugins/files/probe-media",
            post(handle_plugin_probe_vault_media),
        )
        .route(
            "/api/plugins/files/read-base64",
            post(handle_plugin_read_vault_file_base64),
        )
        .route(
            "/api/plugins/files/save-raw-text",
            post(handle_plugin_save_raw_text),
        )
        .route(
            "/api/plugins/files/tags/get",
            post(handle_plugin_get_vault_file_tags),
        )
        .route(
            "/api/plugins/files/tags/list",
            post(handle_plugin_list_vault_file_tags),
        )
        .route(
            "/api/plugins/files/tags/set",
            post(handle_plugin_set_vault_file_tags),
        )
        .route(
            "/api/plugins/files/tags/batch-update",
            post(handle_plugin_batch_update_vault_file_tags),
        )
        .route("/api/plugins/sync-rules", post(handle_get_sync_rules))
}

/// Handles `POST /api/files/tags/batch-update`.
async fn handle_batch_update_vault_file_tags(
    State(state): State<ServerState>,
    BoundedJson(payload): BoundedJson<BatchUpdateVaultFileTagsBody>,
) -> Result<Response, ServerError> {
    let result = run_blocking(move || {
        Ok(state.core().batch_update_vault_file_tags(
            &payload.relative_paths,
            &payload.add_tags,
            &payload.remove_tags,
        )?)
    })
    .await?;
    middleware::log_debug("transport", "Handled POST /api/files/tags/batch-update.");
    Ok(Json(result).into_response())
}

/// Handles `POST /api/files/tags/get`.
async fn handle_get_vault_file_tags(
    State(state): State<ServerState>,
    BoundedJson(payload): BoundedJson<RelativePathBody>,
) -> Result<Response, ServerError> {
    let detail =
        run_blocking(move || Ok(state.core().get_vault_file_tags(&payload.relative_path)?)).await?;
    middleware::log_debug("transport", "Handled POST /api/files/tags/get.");
    Ok(Json(detail).into_response())
}

/// Handles `POST /api/files/tags/list`.
async fn handle_list_vault_file_tags(
    State(state): State<ServerState>,
    BoundedOptionalJson(payload): BoundedOptionalJson<ListVaultFileTagsBody>,
) -> Result<Response, ServerError> {
    let filter = payload.filter.unwrap_or_default();
    let listing = run_blocking(move || Ok(state.core().list_vault_file_tags(&filter)?)).await?;
    middleware::log_debug("transport", "Handled POST /api/files/tags/list.");
    Ok(Json(listing).into_response())
}

/// Handles `POST /api/files/tags/set`.
async fn handle_set_vault_file_tags(
    State(state): State<ServerState>,
    BoundedJson(payload): BoundedJson<SetVaultFileTagsBody>,
) -> Result<Response, ServerError> {
    let detail = run_blocking(move || {
        Ok(state
            .core()
            .set_vault_file_tags(&payload.relative_path, &payload.tags)?)
    })
    .await?;
    middleware::log_debug("transport", "Handled POST /api/files/tags/set.");
    Ok(Json(detail).into_response())
}

/// Handles `POST /api/plugins/files/tags/batch-update`.
async fn handle_plugin_batch_update_vault_file_tags(
    State(state): State<ServerState>,
    BoundedJson(payload): BoundedJson<PluginBatchUpdateVaultFileTagsBody>,
) -> Result<Response, ServerError> {
    let result = run_blocking(move || {
        Ok(state.core().plugin_batch_update_vault_file_tags(
            &payload.plugin_id,
            &payload.relative_paths,
            &payload.add_tags,
            &payload.remove_tags,
        )?)
    })
    .await?;
    middleware::log_debug(
        "transport",
        "Handled POST /api/plugins/files/tags/batch-update.",
    );
    Ok(Json(result).into_response())
}

/// Handles `POST /api/plugins/files/tags/get`.
async fn handle_plugin_get_vault_file_tags(
    State(state): State<ServerState>,
    BoundedJson(payload): BoundedJson<PluginGetVaultFileTagsBody>,
) -> Result<Response, ServerError> {
    let detail = run_blocking(move || {
        Ok(state
            .core()
            .plugin_get_vault_file_tags(&payload.plugin_id, &payload.relative_path)?)
    })
    .await?;
    middleware::log_debug("transport", "Handled POST /api/plugins/files/tags/get.");
    Ok(Json(detail).into_response())
}

/// Handles `POST /api/plugins/files/tags/list`.
async fn handle_plugin_list_vault_file_tags(
    State(state): State<ServerState>,
    BoundedJson(payload): BoundedJson<PluginListVaultFileTagsBody>,
) -> Result<Response, ServerError> {
    let filter = payload.filter.unwrap_or_default();
    let listing = run_blocking(move || {
        Ok(state
            .core()
            .plugin_list_vault_file_tags(&payload.plugin_id, &filter)?)
    })
    .await?;
    middleware::log_debug("transport", "Handled POST /api/plugins/files/tags/list.");
    Ok(Json(listing).into_response())
}

/// Handles `POST /api/plugins/files/tags/set`.
async fn handle_plugin_set_vault_file_tags(
    State(state): State<ServerState>,
    BoundedJson(payload): BoundedJson<PluginSetVaultFileTagsBody>,
) -> Result<Response, ServerError> {
    let detail = run_blocking(move || {
        Ok(state.core().plugin_set_vault_file_tags(
            &payload.plugin_id,
            &payload.relative_path,
            &payload.tags,
        )?)
    })
    .await?;
    middleware::log_debug("transport", "Handled POST /api/plugins/files/tags/set.");
    Ok(Json(detail).into_response())
}

/// Handles `POST /api/files/copy`.
async fn handle_copy_vault_file(
    State(state): State<ServerState>,
    BoundedJson(payload): BoundedJson<CopyVaultFileBody>,
) -> Result<Response, ServerError> {
    let copied = run_blocking(move || {
        Ok(state
            .core()
            .copy_vault_file(&payload.source_relative_path, &payload.target_relative_path)?)
    })
    .await?;
    middleware::log_debug("transport", "Handled POST /api/files/copy.");
    Ok(Json(copied).into_response())
}

/// Handles `POST /api/files/create-binary`.
async fn handle_create_binary_vault_file(
    State(state): State<ServerState>,
    BoundedBinaryJson(payload): BoundedBinaryJson<CreateBinaryVaultFileBody>,
) -> Result<Response, ServerError> {
    let created = run_blocking(move || {
        Ok(state
            .core()
            .create_binary_vault_file(&payload.relative_path, &payload.bytes_base64)?)
    })
    .await?;
    middleware::log_debug("transport", "Handled POST /api/files/create-binary.");
    Ok(Json(created).into_response())
}

/// Handles `POST /api/files/create-raw-text`.
async fn handle_create_raw_text(
    State(state): State<ServerState>,
    BoundedJson(payload): BoundedJson<CreateRawTextBody>,
) -> Result<Response, ServerError> {
    let created = run_blocking(move || {
        Ok(state
            .core()
            .create_raw_text_file(&payload.relative_path, &payload.content)?)
    })
    .await?;
    middleware::log_debug("transport", "Handled POST /api/files/create-raw-text.");
    Ok(Json(created).into_response())
}

/// Handles `POST /api/files/delete`.
async fn handle_delete_vault_file(
    State(state): State<ServerState>,
    BoundedJson(payload): BoundedJson<DeleteVaultFileBody>,
) -> Result<Response, ServerError> {
    let index_stats = run_blocking(move || {
        Ok(state
            .core()
            .delete_vault_file(&payload.relative_path, payload.expected_revision.as_deref())?)
    })
    .await?;
    middleware::log_debug("transport", "Handled POST /api/files/delete.");
    Ok(Json(index_stats).into_response())
}

/// Handles `POST /api/plugins/sync-rules`, enforcing `sync:rules` when `pluginId` is supplied.
async fn handle_get_sync_rules(
    State(state): State<ServerState>,
    BoundedJson(payload): BoundedJson<SyncRulesBody>,
) -> Result<Response, ServerError> {
    let rules = run_blocking(move || match payload.plugin_id.as_deref() {
        Some(plugin_id) => Ok(state
            .core()
            .plugin_get_sync_rules_for(plugin_id, &payload.relative_path)?),
        None => Ok(state.core().get_sync_rules_for(&payload.relative_path)?),
    })
    .await?;
    middleware::log_debug("sync", "Handled POST /api/plugins/sync-rules.");
    Ok(Json(rules).into_response())
}

/// Handles `GET /api/file-handlers`.
async fn handle_list_file_handlers(
    State(state): State<ServerState>,
) -> Result<Response, ServerError> {
    let handlers = run_blocking(move || Ok(state.core().list_file_handlers()?)).await?;
    middleware::log_debug("transport", "Handled GET /api/file-handlers.");
    Ok(Json(handlers).into_response())
}

/// Handles `GET /api/link-handlers`.
async fn handle_list_link_handlers(
    State(state): State<ServerState>,
) -> Result<Response, ServerError> {
    let handlers = run_blocking(move || Ok(state.core().list_link_handlers()?)).await?;
    middleware::log_debug("transport", "Handled GET /api/link-handlers.");
    Ok(Json(handlers).into_response())
}

/// Handles `GET /api/files`.
async fn handle_list_vault_files(
    State(state): State<ServerState>,
) -> Result<Response, ServerError> {
    let files = run_blocking(move || Ok(state.core().list_vault_files()?)).await?;
    middleware::log_debug("transport", "Handled GET /api/files.");
    Ok(Json(files).into_response())
}

/// Handles `POST /api/files/page`, returning paginated vault files and continuation metadata.
async fn handle_list_vault_files_page(
    State(state): State<ServerState>,
    BoundedOptionalJson(payload): BoundedOptionalJson<ListVaultFilesBody>,
) -> Result<Response, ServerError> {
    let filter = payload.filter.unwrap_or_default();
    let page = run_blocking(move || Ok(state.core().list_vault_files_page(filter)?)).await?;
    middleware::log_debug("transport", "Handled POST /api/files/page.");
    Ok(Json(page).into_response())
}

/// Handles `POST /api/files/move`.
async fn handle_move_vault_file(
    State(state): State<ServerState>,
    BoundedJson(payload): BoundedJson<MoveVaultFileBody>,
) -> Result<Response, ServerError> {
    let moved = run_blocking(move || {
        Ok(state.core().move_vault_file(
            &payload.old_relative_path,
            &payload.new_relative_path,
            payload.expected_revision.as_deref(),
        )?)
    })
    .await?;
    middleware::log_debug("transport", "Handled POST /api/files/move.");
    Ok(Json(moved).into_response())
}

/// Handles `POST /api/files/open-externally`, validating path safety before returning 501.
async fn handle_open_file_externally(
    State(state): State<ServerState>,
    BoundedJson(payload): BoundedJson<RelativePathBody>,
) -> Result<Response, ServerError> {
    let _ = run_blocking(move || {
        Ok(state
            .core()
            .resolve_vault_file_path(&payload.relative_path)?)
    })
    .await?;
    Err(ServerError::ExternalOpenUnsupported)
}

/// Handles `POST /api/files/open`.
async fn handle_open_vault_file(
    State(state): State<ServerState>,
    BoundedJson(payload): BoundedJson<OpenVaultFileBody>,
) -> Result<Response, ServerError> {
    let opened = run_blocking(move || {
        Ok(state
            .core()
            .open_vault_file(&payload.relative_path, payload.mime_type.as_deref())?)
    })
    .await?;
    middleware::log_debug("transport", "Handled POST /api/files/open.");
    Ok(Json(opened).into_response())
}

/// Handles `POST /api/plugins/files/copy`, enforcing plugin `file:write` permission.
async fn handle_plugin_copy_vault_file(
    State(state): State<ServerState>,
    BoundedJson(payload): BoundedJson<PluginCopyVaultFileBody>,
) -> Result<Response, ServerError> {
    let copied = run_blocking(move || {
        Ok(state.core().plugin_copy_vault_file(
            &payload.plugin_id,
            &payload.source_relative_path,
            &payload.target_relative_path,
        )?)
    })
    .await?;
    middleware::log_debug("transport", "Handled POST /api/plugins/files/copy.");
    Ok(Json(copied).into_response())
}

/// Handles `POST /api/plugins/files/create-binary`, enforcing plugin `file:write` permission.
async fn handle_plugin_create_binary_vault_file(
    State(state): State<ServerState>,
    BoundedBinaryJson(payload): BoundedBinaryJson<PluginCreateBinaryVaultFileBody>,
) -> Result<Response, ServerError> {
    let created = run_blocking(move || {
        Ok(state.core().plugin_create_binary_vault_file(
            &payload.plugin_id,
            &payload.relative_path,
            &payload.bytes_base64,
        )?)
    })
    .await?;
    middleware::log_debug(
        "transport",
        "Handled POST /api/plugins/files/create-binary.",
    );
    Ok(Json(created).into_response())
}

/// Handles `POST /api/plugins/files/create-raw-text`, enforcing plugin `file:write` permission.
async fn handle_plugin_create_raw_text(
    State(state): State<ServerState>,
    BoundedJson(payload): BoundedJson<PluginCreateRawTextBody>,
) -> Result<Response, ServerError> {
    let created = run_blocking(move || {
        Ok(state.core().plugin_create_raw_text_file(
            &payload.plugin_id,
            &payload.relative_path,
            &payload.content,
        )?)
    })
    .await?;
    middleware::log_debug(
        "transport",
        "Handled POST /api/plugins/files/create-raw-text.",
    );
    Ok(Json(created).into_response())
}

/// Handles `POST /api/plugins/files/delete`, enforcing plugin `file:write` permission.
async fn handle_plugin_delete_vault_file(
    State(state): State<ServerState>,
    BoundedJson(payload): BoundedJson<PluginDeleteVaultFileBody>,
) -> Result<Response, ServerError> {
    let index_stats = run_blocking(move || {
        Ok(state.core().plugin_delete_vault_file(
            &payload.plugin_id,
            &payload.relative_path,
            payload.expected_revision.as_deref(),
        )?)
    })
    .await?;
    middleware::log_debug("transport", "Handled POST /api/plugins/files/delete.");
    Ok(Json(index_stats).into_response())
}

/// Handles `POST /api/plugins/files/move`, enforcing plugin `file:write` permission.
async fn handle_plugin_move_vault_file(
    State(state): State<ServerState>,
    BoundedJson(payload): BoundedJson<PluginMoveVaultFileBody>,
) -> Result<Response, ServerError> {
    let moved = run_blocking(move || {
        Ok(state.core().plugin_move_vault_file(
            &payload.plugin_id,
            &payload.old_relative_path,
            &payload.new_relative_path,
            payload.expected_revision.as_deref(),
        )?)
    })
    .await?;
    middleware::log_debug("transport", "Handled POST /api/plugins/files/move.");
    Ok(Json(moved).into_response())
}

/// Handles `POST /api/plugins/files/probe-media`, enforcing plugin `file:read` permission.
async fn handle_plugin_probe_vault_media(
    State(state): State<ServerState>,
    BoundedJson(payload): BoundedJson<PluginReadFileBody>,
) -> Result<Response, ServerError> {
    let report = run_blocking(move || {
        Ok(state
            .core()
            .plugin_probe_vault_media(&payload.plugin_id, &payload.relative_path)?)
    })
    .await?;
    middleware::log_debug("transport", "Handled POST /api/plugins/files/probe-media.");
    Ok(Json(report).into_response())
}

/// Handles `POST /api/plugins/files/read-base64`, enforcing plugin `file:read` permission.
async fn handle_plugin_read_vault_file_base64(
    State(state): State<ServerState>,
    BoundedJson(payload): BoundedJson<PluginReadFileBody>,
) -> Result<Response, ServerError> {
    let encoded = run_blocking(move || {
        Ok(state
            .core()
            .plugin_read_vault_file_base64(&payload.plugin_id, &payload.relative_path)?)
    })
    .await?;
    middleware::log_debug("transport", "Handled POST /api/plugins/files/read-base64.");
    Ok(Json(encoded).into_response())
}

/// Handles `POST /api/plugins/files/save-raw-text`, enforcing plugin `file:write` permission.
async fn handle_plugin_save_raw_text(
    State(state): State<ServerState>,
    BoundedJson(payload): BoundedJson<PluginSaveRawTextBody>,
) -> Result<Response, ServerError> {
    let saved = run_blocking(move || {
        Ok(state.core().plugin_save_raw_text_file(
            &payload.plugin_id,
            &payload.relative_path,
            &payload.content,
            &payload.expected_revision,
        )?)
    })
    .await?;
    middleware::log_debug(
        "transport",
        "Handled POST /api/plugins/files/save-raw-text.",
    );
    Ok(Json(saved).into_response())
}

/// Handles `POST /api/files/probe-media`.
async fn handle_probe_vault_media(
    State(state): State<ServerState>,
    BoundedJson(payload): BoundedJson<RelativePathBody>,
) -> Result<Response, ServerError> {
    let report =
        run_blocking(move || Ok(state.core().probe_vault_media(&payload.relative_path)?)).await?;
    middleware::log_debug("transport", "Handled POST /api/files/probe-media.");
    Ok(Json(report).into_response())
}

/// Handles `GET` and `HEAD /api/files/raw/{*relative_path}` with `Last-Modified`, HTTP-date
/// `If-Range`, zero-read `304`/`HEAD`, and bounded-chunk streaming `200`/`206`/`416` without
/// buffering full media files in RAM.
async fn handle_raw_vault_file(
    State(state): State<ServerState>,
    method: Method,
    headers: HeaderMap,
    uri: Uri,
) -> Result<Response, ServerError> {
    let raw_relative = uri
        .path()
        .strip_prefix("/api/files/raw/")
        .ok_or(ServerError::InvalidPathSegment)?;
    let relative_path = security::percent_decode_relative_path(raw_relative)?;
    let if_none_match = binary::extract_if_none_match_header(&headers).map(Cow::into_owned);
    let if_range = binary::extract_raw_if_range_header(&headers);
    let range_header = binary::extract_single_range_header(&headers).map(str::to_owned);
    let is_head = method == Method::HEAD;
    let log_core = state.core().clone();
    let prepared = run_blocking(move || {
        let handle = state.core().resolve_vault_file_handle(&relative_path)?;
        let content_type = handle.content_type();
        let (file, metadata) = handle.open_verified_file()?;
        binary::prepare_vault_file_stream_response(
            file,
            &metadata,
            content_type,
            is_head,
            if_none_match.as_deref(),
            &if_range,
            range_header.as_deref(),
        )
    })
    .await?;
    middleware::log_debug("transport", "Handled GET /api/files/raw.");
    Ok(binary::build_streaming_vault_file_response(
        prepared, &log_core,
    ))
}

/// Handles `POST /api/files/read-base64`.
async fn handle_read_vault_file_base64(
    State(state): State<ServerState>,
    BoundedJson(payload): BoundedJson<RelativePathBody>,
) -> Result<Response, ServerError> {
    let encoded = run_blocking(move || {
        Ok(state
            .core()
            .read_vault_file_base64(&payload.relative_path)?)
    })
    .await?;
    middleware::log_debug("transport", "Handled POST /api/files/read-base64.");
    Ok(Json(encoded).into_response())
}

/// Handles `POST /api/files/reveal`, validating path safety before returning 501.
async fn handle_reveal_file_in_explorer(
    State(state): State<ServerState>,
    BoundedJson(payload): BoundedJson<RelativePathBody>,
) -> Result<Response, ServerError> {
    let _ = run_blocking(move || {
        Ok(state
            .core()
            .resolve_vault_file_path(&payload.relative_path)?)
    })
    .await?;
    Err(ServerError::ExternalOpenUnsupported)
}

/// Handles `POST /api/files/save-raw-text`.
async fn handle_save_raw_text(
    State(state): State<ServerState>,
    BoundedJson(payload): BoundedJson<SaveRawTextBody>,
) -> Result<Response, ServerError> {
    let saved = run_blocking(move || {
        Ok(state.core().save_raw_text_file(
            &payload.relative_path,
            &payload.content,
            &payload.expected_revision,
        )?)
    })
    .await?;
    middleware::log_debug("transport", "Handled POST /api/files/save-raw-text.");
    Ok(Json(saved).into_response())
}

/// Handles `POST /api/file-handlers/set`.
async fn handle_set_file_handler(
    State(state): State<ServerState>,
    BoundedJson(payload): BoundedJson<SetFileHandlerBody>,
) -> Result<Response, ServerError> {
    let handlers = run_blocking(move || {
        Ok(state
            .core()
            .set_file_handler(&payload.extension, &payload.handler)?)
    })
    .await?;
    middleware::log_debug("transport", "Handled POST /api/file-handlers/set.");
    Ok(Json(handlers).into_response())
}

/// Handles `POST /api/link-handlers/set`.
async fn handle_set_link_handler(
    State(state): State<ServerState>,
    BoundedJson(payload): BoundedJson<SetLinkHandlerBody>,
) -> Result<Response, ServerError> {
    let handlers = run_blocking(move || {
        Ok(state
            .core()
            .set_link_handler(&payload.target, &payload.handler)?)
    })
    .await?;
    middleware::log_debug("transport", "Handled POST /api/link-handlers/set.");
    Ok(Json(handlers).into_response())
}
