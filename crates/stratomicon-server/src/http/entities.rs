// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Entity-blind `.nom` entity CRUD, active schema introspection, folder management,
//! and `SQLite` index rebuild HTTP routes.

use axum::extract::State;
use axum::http::Uri;
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use serde::de::Error as DeError;
use serde::{Deserialize, Deserializer};
use serde_json::{Map as JsonMap, Value as JsonValue};
use stratomicon_protocol::{
    CreateEntityRequestDto, EntityFilterDto, LinkGraphRequestDto, NomFileDto, VaultQueryDto,
};

use crate::error::ServerError;
use crate::security;
use crate::state::{run_blocking, ServerState};

use super::middleware::{
    self, BoundedJson, BoundedOptionalJson, EmptyJsonObject, RelativePathBody,
};

/// Request wrapper for `POST /api/entities/create`.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct CreateEntityBody {
    request: CreateEntityRequestDto,
}

/// Request wrapper for `POST /api/folders/delete`.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct DeleteFolderBody {
    #[serde(default)]
    recursive: bool,
    relative_path: String,
}

/// Request wrapper for `POST /api/entities/delete`.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct EntityIdBody {
    entity_id: String,
    #[serde(default)]
    expected_revision: Option<String>,
}

/// Request wrapper for `POST /api/entities/graph` accepting either `{ "request": LinkGraphRequestDto }`
/// (frontend transport convention) or a direct flattened [`LinkGraphRequestDto`].
#[derive(Default)]
struct GetLinkGraphBody(LinkGraphRequestDto);

impl<'de> Deserialize<'de> for GetLinkGraphBody {
    fn deserialize<D>(deserializer: D) -> Result<Self, D::Error>
    where
        D: Deserializer<'de>,
    {
        let mut map = JsonMap::deserialize(deserializer)?;
        if let Some(inner) = map.remove("request") {
            if !map.is_empty() {
                return Err(DeError::custom(
                    "wrapped request envelope must not contain sibling keys",
                ));
            }
            if inner.is_null() {
                return Ok(Self(LinkGraphRequestDto::default()));
            }
            let parsed = LinkGraphRequestDto::deserialize(inner).map_err(DeError::custom)?;
            return Ok(Self(parsed));
        }
        let parsed =
            LinkGraphRequestDto::deserialize(JsonValue::Object(map)).map_err(DeError::custom)?;
        Ok(Self(parsed))
    }
}

/// Request wrapper for `POST /api/entities/list`.
#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ListEntitiesBody {
    #[serde(default)]
    filter: Option<EntityFilterDto>,
}

/// Request wrapper for `POST /api/entities/move`.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct MoveEntityBody {
    entity_id: String,
    #[serde(default)]
    expected_revision: Option<String>,
    new_relative_path: String,
}

/// Request wrapper for `POST /api/folders/copy`.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct CopyFolderBody {
    source_relative_path: String,
    target_relative_path: String,
}

/// Request wrapper for `POST /api/folders/move`.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct MoveFolderBody {
    new_relative_path: String,
    old_relative_path: String,
}

/// Request wrapper for `POST /api/plugins/folders/copy`.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PluginCopyFolderBody {
    plugin_id: String,
    source_relative_path: String,
    target_relative_path: String,
}

/// Request wrapper for `POST /api/plugins/folders/delete`.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PluginDeleteFolderBody {
    plugin_id: String,
    #[serde(default)]
    recursive: bool,
    relative_path: String,
}

/// Request wrapper for `POST /api/plugins/folders/move`.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PluginMoveFolderBody {
    new_relative_path: String,
    old_relative_path: String,
    plugin_id: String,
}

/// Request wrapper for `POST /api/plugins/folders/rename`.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PluginRenameFolderBody {
    new_name: String,
    old_relative_path: String,
    plugin_id: String,
}

/// Request wrapper for `POST /api/query` accepting either `{ "query": VaultQueryDto }`
/// (frontend transport convention) or a direct flattened [`VaultQueryDto`].
///
/// Any payload containing a `"query"` key decodes strictly as the wrapped envelope and fails
/// closed with HTTP `400` if paired with sibling keys.
#[derive(Default)]
struct QueryVaultBody(VaultQueryDto);

impl<'de> Deserialize<'de> for QueryVaultBody {
    fn deserialize<D>(deserializer: D) -> Result<Self, D::Error>
    where
        D: Deserializer<'de>,
    {
        let mut map = JsonMap::deserialize(deserializer)?;
        if let Some(inner) = map.remove("query") {
            if !map.is_empty() {
                return Err(DeError::custom(
                    "wrapped query envelope must not contain sibling keys",
                ));
            }
            if inner.is_null() {
                return Ok(Self(VaultQueryDto::default()));
            }
            let parsed = VaultQueryDto::deserialize(inner).map_err(DeError::custom)?;
            return Ok(Self(parsed));
        }
        let parsed = VaultQueryDto::deserialize(JsonValue::Object(map)).map_err(DeError::custom)?;
        Ok(Self(parsed))
    }
}

/// Request wrapper for `POST /api/folders/rename`.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RenameFolderBody {
    new_name: String,
    old_relative_path: String,
}

/// Request wrapper for `POST /api/index/repair`.
#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RepairIndexBody {
    #[serde(default)]
    force_rebuild: Option<bool>,
}

/// Request wrapper for `POST /api/entities/save`.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SaveEntityBody {
    #[serde(default)]
    change_group_id: Option<String>,
    expected_revision: String,
    file: NomFileDto,
}

/// Request wrapper for `POST /api/entities/save-raw`.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SaveRawNomBody {
    entity_id: String,
    expected_revision: String,
    raw_source: String,
}

/// Request wrapper for `POST /api/entities/save-raw-file`.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SaveRawNomFileBody {
    expected_revision: String,
    raw_source: String,
    relative_path: String,
}

/// Request wrapper for `POST /api/entities/validate-raw`.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ValidateRawNomBody {
    raw_source: String,
    #[serde(default)]
    relative_path: Option<String>,
}

/// Builds the sub-router for entity, active schema, folder, and index HTTP endpoints.
pub(super) fn router() -> Router<ServerState> {
    Router::new()
        .route("/api/schema", get(handle_get_active_schema))
        .route("/api/query", post(handle_query_vault))
        .route("/api/entities/graph", post(handle_get_link_graph))
        .route("/api/entities/list", post(handle_list_entities))
        .route("/api/entities/page", post(handle_list_entities_page))
        .route("/api/entities/create", post(handle_create_entity))
        .route("/api/entities/save", post(handle_save_entity))
        .route("/api/entities/save-raw", post(handle_save_raw_nom))
        .route(
            "/api/entities/save-raw-file",
            post(handle_save_raw_nom_file),
        )
        .route("/api/entities/validate-raw", post(handle_validate_raw_nom))
        .route("/api/entities/move", post(handle_move_entity))
        .route("/api/entities/delete", post(handle_delete_entity))
        .route("/api/entities/{entity_id}", get(handle_get_entity))
        .route("/api/folders", get(handle_list_folders))
        .route("/api/folders/copy", post(handle_copy_folder))
        .route("/api/folders/create", post(handle_create_folder))
        .route("/api/folders/delete", post(handle_delete_folder))
        .route("/api/folders/move", post(handle_move_folder))
        .route("/api/folders/rename", post(handle_rename_folder))
        .route("/api/plugins/folders/copy", post(handle_plugin_copy_folder))
        .route(
            "/api/plugins/folders/delete",
            post(handle_plugin_delete_folder),
        )
        .route("/api/plugins/folders/move", post(handle_plugin_move_folder))
        .route(
            "/api/plugins/folders/rename",
            post(handle_plugin_rename_folder),
        )
        .route("/api/index/health", get(handle_get_index_health))
        .route("/api/index/rebuild", post(handle_rebuild_index))
        .route("/api/index/repair", post(handle_repair_index))
}

/// Handles `POST /api/entities/create`.
async fn handle_create_entity(
    State(state): State<ServerState>,
    BoundedJson(payload): BoundedJson<CreateEntityBody>,
) -> Result<Response, ServerError> {
    let detail = run_blocking(move || Ok(state.core().create_entity(payload.request)?)).await?;
    middleware::log_debug("transport", "Handled POST /api/entities/create.");
    Ok(Json(detail).into_response())
}

/// Handles `POST /api/folders/create`.
async fn handle_create_folder(
    State(state): State<ServerState>,
    BoundedJson(payload): BoundedJson<RelativePathBody>,
) -> Result<Response, ServerError> {
    let folders =
        run_blocking(move || Ok(state.core().create_folder(&payload.relative_path)?)).await?;
    middleware::log_debug("transport", "Handled POST /api/folders/create.");
    Ok(Json(folders).into_response())
}

/// Handles `POST /api/entities/delete`.
async fn handle_delete_entity(
    State(state): State<ServerState>,
    BoundedJson(payload): BoundedJson<EntityIdBody>,
) -> Result<Response, ServerError> {
    let index_stats = run_blocking(move || {
        Ok(state
            .core()
            .delete_entity(&payload.entity_id, payload.expected_revision.as_deref())?)
    })
    .await?;
    middleware::log_debug("transport", "Handled POST /api/entities/delete.");
    Ok(Json(index_stats).into_response())
}

/// Handles `POST /api/folders/delete`.
async fn handle_delete_folder(
    State(state): State<ServerState>,
    BoundedJson(payload): BoundedJson<DeleteFolderBody>,
) -> Result<Response, ServerError> {
    let deleted = run_blocking(move || {
        Ok(state
            .core()
            .delete_folder(&payload.relative_path, payload.recursive)?)
    })
    .await?;
    middleware::log_debug("transport", "Handled POST /api/folders/delete.");
    Ok(Json(deleted).into_response())
}

/// Handles `GET /api/schema`.
async fn handle_get_active_schema(
    State(state): State<ServerState>,
) -> Result<Response, ServerError> {
    let schema = run_blocking(move || Ok(state.core().get_active_schema()?)).await?;
    middleware::log_debug("transport", "Handled GET /api/schema.");
    Ok(Json(schema).into_response())
}

/// Handles `GET /api/entities/{entity_id}`.
async fn handle_get_entity(
    State(state): State<ServerState>,
    uri: Uri,
) -> Result<Response, ServerError> {
    let raw_entity_id = uri
        .path()
        .strip_prefix("/api/entities/")
        .ok_or(ServerError::InvalidPathSegment)?;
    let entity_id = security::percent_decode_single_segment(raw_entity_id)?;
    let detail = run_blocking(move || Ok(state.core().get_entity(&entity_id)?)).await?;
    middleware::log_debug("transport", "Handled GET /api/entities/{entity_id}.");
    Ok(Json(detail).into_response())
}

/// Handles `GET /api/index/health`.
async fn handle_get_index_health(
    State(state): State<ServerState>,
) -> Result<Response, ServerError> {
    let health = run_blocking(move || Ok(state.core().get_index_health()?)).await?;
    middleware::log_debug("index", "Handled GET /api/index/health.");
    Ok(Json(health).into_response())
}

/// Handles `POST /api/entities/graph`, returning the global or local `N`-hop vault link graph.
async fn handle_get_link_graph(
    State(state): State<ServerState>,
    BoundedOptionalJson(GetLinkGraphBody(request)): BoundedOptionalJson<GetLinkGraphBody>,
) -> Result<Response, ServerError> {
    let graph = run_blocking(move || Ok(state.core().get_link_graph(request)?)).await?;
    middleware::log_debug("index", "Handled POST /api/entities/graph.");
    Ok(Json(graph).into_response())
}

/// Handles `POST /api/entities/list`.
async fn handle_list_entities(
    State(state): State<ServerState>,
    BoundedOptionalJson(payload): BoundedOptionalJson<ListEntitiesBody>,
) -> Result<Response, ServerError> {
    let filter = payload.filter.unwrap_or_default();
    let entities = run_blocking(move || Ok(state.core().list_entities(filter)?)).await?;
    middleware::log_debug("index", "Handled POST /api/entities/list.");
    Ok(Json(entities).into_response())
}

/// Handles `POST /api/entities/page`, returning paginated entity summaries and continuation metadata.
async fn handle_list_entities_page(
    State(state): State<ServerState>,
    BoundedOptionalJson(payload): BoundedOptionalJson<ListEntitiesBody>,
) -> Result<Response, ServerError> {
    let filter = payload.filter.unwrap_or_default();
    let page = run_blocking(move || Ok(state.core().list_entities_page(filter)?)).await?;
    middleware::log_debug("index", "Handled POST /api/entities/page.");
    Ok(Json(page).into_response())
}

/// Handles `GET /api/folders`.
async fn handle_list_folders(State(state): State<ServerState>) -> Result<Response, ServerError> {
    let folders = run_blocking(move || Ok(state.core().list_folders()?)).await?;
    middleware::log_debug("transport", "Handled GET /api/folders.");
    Ok(Json(folders).into_response())
}

/// Handles `POST /api/entities/move`.
async fn handle_move_entity(
    State(state): State<ServerState>,
    BoundedJson(payload): BoundedJson<MoveEntityBody>,
) -> Result<Response, ServerError> {
    let detail = run_blocking(move || {
        Ok(state.core().move_entity(
            &payload.entity_id,
            &payload.new_relative_path,
            payload.expected_revision.as_deref(),
        )?)
    })
    .await?;
    middleware::log_debug("transport", "Handled POST /api/entities/move.");
    Ok(Json(detail).into_response())
}

/// Handles `POST /api/folders/copy`.
async fn handle_copy_folder(
    State(state): State<ServerState>,
    BoundedJson(payload): BoundedJson<CopyFolderBody>,
) -> Result<Response, ServerError> {
    let copied = run_blocking(move || {
        Ok(state
            .core()
            .copy_folder(&payload.source_relative_path, &payload.target_relative_path)?)
    })
    .await?;
    middleware::log_debug("transport", "Handled POST /api/folders/copy.");
    Ok(Json(copied).into_response())
}

/// Handles `POST /api/folders/move`.
async fn handle_move_folder(
    State(state): State<ServerState>,
    BoundedJson(payload): BoundedJson<MoveFolderBody>,
) -> Result<Response, ServerError> {
    let moved = run_blocking(move || {
        Ok(state
            .core()
            .move_folder(&payload.old_relative_path, &payload.new_relative_path)?)
    })
    .await?;
    middleware::log_debug("transport", "Handled POST /api/folders/move.");
    Ok(Json(moved).into_response())
}

/// Handles `POST /api/plugins/folders/copy`, enforcing plugin `file:write` permission.
async fn handle_plugin_copy_folder(
    State(state): State<ServerState>,
    BoundedJson(payload): BoundedJson<PluginCopyFolderBody>,
) -> Result<Response, ServerError> {
    let copied = run_blocking(move || {
        Ok(state.core().plugin_copy_folder(
            &payload.plugin_id,
            &payload.source_relative_path,
            &payload.target_relative_path,
        )?)
    })
    .await?;
    middleware::log_debug("transport", "Handled POST /api/plugins/folders/copy.");
    Ok(Json(copied).into_response())
}

/// Handles `POST /api/plugins/folders/delete`, enforcing plugin `file:write` permission.
async fn handle_plugin_delete_folder(
    State(state): State<ServerState>,
    BoundedJson(payload): BoundedJson<PluginDeleteFolderBody>,
) -> Result<Response, ServerError> {
    let deleted = run_blocking(move || {
        Ok(state.core().plugin_delete_folder(
            &payload.plugin_id,
            &payload.relative_path,
            payload.recursive,
        )?)
    })
    .await?;
    middleware::log_debug("transport", "Handled POST /api/plugins/folders/delete.");
    Ok(Json(deleted).into_response())
}

/// Handles `POST /api/plugins/folders/move`, enforcing plugin `file:write` permission.
async fn handle_plugin_move_folder(
    State(state): State<ServerState>,
    BoundedJson(payload): BoundedJson<PluginMoveFolderBody>,
) -> Result<Response, ServerError> {
    let moved = run_blocking(move || {
        Ok(state.core().plugin_move_folder(
            &payload.plugin_id,
            &payload.old_relative_path,
            &payload.new_relative_path,
        )?)
    })
    .await?;
    middleware::log_debug("transport", "Handled POST /api/plugins/folders/move.");
    Ok(Json(moved).into_response())
}

/// Handles `POST /api/plugins/folders/rename`, enforcing plugin `file:write` permission.
async fn handle_plugin_rename_folder(
    State(state): State<ServerState>,
    BoundedJson(payload): BoundedJson<PluginRenameFolderBody>,
) -> Result<Response, ServerError> {
    let renamed = run_blocking(move || {
        Ok(state.core().plugin_rename_folder(
            &payload.plugin_id,
            &payload.old_relative_path,
            &payload.new_name,
        )?)
    })
    .await?;
    middleware::log_debug("transport", "Handled POST /api/plugins/folders/rename.");
    Ok(Json(renamed).into_response())
}

/// Handles `POST /api/query`, executing a declarative, schema-aware vault query over the read pool.
async fn handle_query_vault(
    State(state): State<ServerState>,
    BoundedOptionalJson(QueryVaultBody(query)): BoundedOptionalJson<QueryVaultBody>,
) -> Result<Response, ServerError> {
    let result = run_blocking(move || Ok(state.core().query_vault(query)?)).await?;
    middleware::log_debug("index", "Handled POST /api/query.");
    Ok(Json(result).into_response())
}

/// Handles `POST /api/index/rebuild`.
async fn handle_rebuild_index(
    State(state): State<ServerState>,
    BoundedOptionalJson(_): BoundedOptionalJson<EmptyJsonObject>,
) -> Result<Response, ServerError> {
    let index_stats = run_blocking(move || Ok(state.core().rebuild_index()?)).await?;
    middleware::log_debug("index", "Handled POST /api/index/rebuild.");
    Ok(Json(index_stats).into_response())
}

/// Handles `POST /api/index/repair`.
async fn handle_repair_index(
    State(state): State<ServerState>,
    BoundedOptionalJson(payload): BoundedOptionalJson<RepairIndexBody>,
) -> Result<Response, ServerError> {
    let force_rebuild = payload.force_rebuild.unwrap_or(false);
    let report = run_blocking(move || Ok(state.core().repair_index(force_rebuild)?)).await?;
    middleware::log_debug("index", "Handled POST /api/index/repair.");
    Ok(Json(report).into_response())
}

/// Handles `POST /api/folders/rename`.
async fn handle_rename_folder(
    State(state): State<ServerState>,
    BoundedJson(payload): BoundedJson<RenameFolderBody>,
) -> Result<Response, ServerError> {
    let renamed = run_blocking(move || {
        Ok(state
            .core()
            .rename_folder(&payload.old_relative_path, &payload.new_name)?)
    })
    .await?;
    middleware::log_debug("transport", "Handled POST /api/folders/rename.");
    Ok(Json(renamed).into_response())
}

/// Handles `POST /api/entities/save`.
async fn handle_save_entity(
    State(state): State<ServerState>,
    BoundedJson(payload): BoundedJson<SaveEntityBody>,
) -> Result<Response, ServerError> {
    let detail = run_blocking(move || {
        Ok(state.core().save_entity_in_group(
            payload.file,
            &payload.expected_revision,
            payload.change_group_id.as_deref(),
        )?)
    })
    .await?;
    middleware::log_debug("transport", "Handled POST /api/entities/save.");
    Ok(Json(detail).into_response())
}

/// Handles `POST /api/entities/save-raw`.
async fn handle_save_raw_nom(
    State(state): State<ServerState>,
    BoundedJson(payload): BoundedJson<SaveRawNomBody>,
) -> Result<Response, ServerError> {
    let detail = run_blocking(move || {
        Ok(state.core().save_raw_nom(
            &payload.entity_id,
            &payload.raw_source,
            &payload.expected_revision,
        )?)
    })
    .await?;
    middleware::log_debug("nom", "Handled POST /api/entities/save-raw.");
    Ok(Json(detail).into_response())
}

/// Handles `POST /api/entities/save-raw-file`, allowing Layer 1 invalid `.nom` saves with diagnostics.
async fn handle_save_raw_nom_file(
    State(state): State<ServerState>,
    BoundedJson(payload): BoundedJson<SaveRawNomFileBody>,
) -> Result<Response, ServerError> {
    let outcome = run_blocking(move || {
        Ok(state.core().save_raw_nom_file(
            &payload.relative_path,
            &payload.raw_source,
            &payload.expected_revision,
        )?)
    })
    .await?;
    middleware::log_debug("nom", "Handled POST /api/entities/save-raw-file.");
    Ok(Json(outcome).into_response())
}

/// Handles `POST /api/entities/validate-raw`.
async fn handle_validate_raw_nom(
    State(state): State<ServerState>,
    BoundedJson(payload): BoundedJson<ValidateRawNomBody>,
) -> Result<Response, ServerError> {
    let validation = run_blocking(move || {
        Ok(state
            .core()
            .validate_raw_nom(payload.relative_path.as_deref(), &payload.raw_source)?)
    })
    .await?;
    middleware::log_debug("nom", "Handled POST /api/entities/validate-raw.");
    Ok(Json(validation).into_response())
}
