// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! MCP `2026-07-28` tool argument decoding, execution handlers, and `CallToolResult` envelopes.

use serde::de::DeserializeOwned;
use serde::Deserialize;
use serde_json::{json, Map as JsonMap, Value as JsonValue};
use stratomicon_core::{CoreError, MAX_SEARCH_RESULTS};
use stratomicon_protocol::{
    AppendBlockRequestDto, BeginChangeGroupRequestDto, CreateEntityRequestDto,
    DeleteBlockRequestDto, EntityFilterDto, ErrorEnvelopeDto, InsertBlockAfterRequestDto,
    LinkGraphRequestDto, ListDocumentHistoryRequestDto, MoveBlockRequestDto, NomFileDto,
    RemoveEntityFieldRequestDto, RestoreDocumentVersionRequestDto, SetEntityFieldRequestDto,
    UpdateBlockRequestDto, VaultFileFilterDto, VaultFileTagFilterDto, VaultQueryDto,
};

use crate::error::ServerError;
use crate::mcp::protocol::{build_complete_result, compact_mcp_json};
use crate::state::ServerState;

use super::validation;

/// Default page size applied when MCP `list_entities` omits `limit` (matches `query_vault`).
const DEFAULT_MCP_LIST_ENTITIES_LIMIT: usize = 50;

/// Arguments for `cancel_change_group`.
#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct CancelChangeGroupArguments {
    change_group_id: String,
    #[serde(default)]
    reason: Option<String>,
}

/// Arguments for `get_change_group` and `finish_change_group`.
#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct ChangeGroupIdArguments {
    change_group_id: String,
}

/// Arguments for `delete_entity`.
#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct DeleteEntityArguments {
    entity_id: String,
    #[serde(default)]
    expected_revision: Option<String>,
}

/// Arguments for `get_entity`.
#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct EntityIdArguments {
    entity_id: String,
}

/// Arguments for `get_history_snapshot`.
#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct HistoryEntryIdArguments {
    entry_id: String,
}

/// Arguments for `invoke_plugin_command`.
#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct InvokePluginArguments {
    command: String,
    payload: Option<JsonValue>,
    plugin_id: String,
}

/// Arguments for `move_entity`.
#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct MoveEntityArguments {
    entity_id: String,
    #[serde(default)]
    expected_revision: Option<String>,
    new_relative_path: String,
}

/// Arguments for `move_vault_file`.
#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct MoveVaultFileArguments {
    #[serde(default)]
    expected_revision: Option<String>,
    new_relative_path: String,
    old_relative_path: String,
}

/// Arguments for `open_vault`.
#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct OpenVaultArguments {
    raw_path: Option<String>,
    #[serde(default = "default_seed_if_empty")]
    seed_if_empty: bool,
}

/// Arguments for `open_vault_file`.
#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct OpenVaultFileArguments {
    mime_type: Option<String>,
    relative_path: String,
}

/// Arguments for tools accepting a single `relativePath`.
#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct RelativePathArguments {
    relative_path: String,
}

/// Arguments for `list_vault_file_tags`.
#[derive(Default, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct ListVaultFileTagsArguments {
    #[serde(default)]
    folder_prefix: Option<String>,
    #[serde(default)]
    include_untagged: bool,
    #[serde(default)]
    tag_prefix: Option<String>,
}

/// Arguments for `set_vault_file_tags`.
#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct SetVaultFileTagsArguments {
    relative_path: String,
    tags: Vec<String>,
}

/// Arguments for `rename_folder`.
#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct RenameFolderArguments {
    new_name: String,
    old_relative_path: String,
}

/// Arguments for `repair_index`.
#[derive(Default, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct RepairIndexArguments {
    #[serde(default)]
    force_rebuild: bool,
}

/// Arguments for `save_entity`.
#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct SaveEntityArguments {
    #[serde(default)]
    change_group_id: Option<String>,
    expected_revision: String,
    file: NomFileDto,
}

/// Arguments for `save_raw_nom`.
#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct SaveRawNomArguments {
    entity_id: String,
    expected_revision: String,
    raw_source: String,
}

/// Arguments for `save_raw_text_file`.
#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct SaveRawTextArguments {
    content: String,
    expected_revision: String,
    relative_path: String,
}

/// Arguments for `get_sync_conflict`.
#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct SyncConflictIdArguments {
    conflict_id: String,
}

/// Executes `append_block`.
pub(super) fn execute_append_block(
    state: &ServerState,
    arguments: JsonValue,
) -> Result<JsonValue, ServerError> {
    validation::ensure_allowed_object_keys(
        &arguments,
        &[
            "block",
            "changeGroupId",
            "dryRun",
            "entityId",
            "expectedRevision",
        ],
    )?;
    if let Some(block) = arguments.get("block") {
        validation::ensure_block_object_keys(
            block,
            &["attributes", "children", "directive", "id"],
            1,
        )?;
    }
    let request: AppendBlockRequestDto = decode_tool_arguments(arguments)?;
    to_compact_json_value(state.core().append_block(request)?)
}

/// Executes `begin_change_group`.
pub(super) fn execute_begin_change_group(
    state: &ServerState,
    arguments: JsonValue,
) -> Result<JsonValue, ServerError> {
    let request: BeginChangeGroupRequestDto = decode_tool_arguments_strict(
        arguments,
        &["description", "dryRun", "origin", "plannedCount", "title"],
    )?;
    to_compact_json_value(state.core().begin_change_group(request)?)
}

/// Executes `cancel_change_group`.
pub(super) fn execute_cancel_change_group(
    state: &ServerState,
    arguments: JsonValue,
) -> Result<JsonValue, ServerError> {
    let parsed: CancelChangeGroupArguments = decode_tool_arguments(arguments)?;
    to_compact_json_value(
        state
            .core()
            .cancel_change_group(&parsed.change_group_id, parsed.reason.as_deref())?,
    )
}

/// Executes `create_entity`.
pub(super) fn execute_create_entity(
    state: &ServerState,
    arguments: JsonValue,
) -> Result<JsonValue, ServerError> {
    let allowed_keys = [
        "attributes",
        "blocks",
        "directive",
        "fields",
        "relativePath",
        "title",
    ];
    validation::ensure_allowed_object_keys(&arguments, &allowed_keys)?;
    validation::ensure_no_null_object_keys(&arguments, &allowed_keys)?;
    validation::ensure_field_array_keys(&arguments, "fields")?;
    validation::ensure_block_array_keys(&arguments, "blocks")?;
    let request: CreateEntityRequestDto = decode_tool_arguments(arguments)?;
    let detail = state.core().create_entity(request)?;
    to_json_value(detail)
}

/// Executes `create_folder`.
pub(super) fn execute_create_folder(
    state: &ServerState,
    arguments: JsonValue,
) -> Result<JsonValue, ServerError> {
    let parsed: RelativePathArguments = decode_tool_arguments(arguments)?;
    let folders = state.core().create_folder(&parsed.relative_path)?;
    Ok(json!({ "folders": folders }))
}

/// Executes `delete_block`.
pub(super) fn execute_delete_block(
    state: &ServerState,
    arguments: JsonValue,
) -> Result<JsonValue, ServerError> {
    let request: DeleteBlockRequestDto = decode_tool_arguments_strict(
        arguments,
        &[
            "blockId",
            "changeGroupId",
            "dryRun",
            "entityId",
            "expectedRevision",
        ],
    )?;
    to_compact_json_value(state.core().delete_block(request)?)
}

/// Executes `delete_entity`.
pub(super) fn execute_delete_entity(
    state: &ServerState,
    arguments: JsonValue,
) -> Result<JsonValue, ServerError> {
    let parsed: DeleteEntityArguments = decode_tool_arguments(arguments)?;
    let index_stats = state
        .core()
        .delete_entity(&parsed.entity_id, parsed.expected_revision.as_deref())?;
    to_json_value(index_stats)
}

/// Executes `finish_change_group`.
pub(super) fn execute_finish_change_group(
    state: &ServerState,
    arguments: JsonValue,
) -> Result<JsonValue, ServerError> {
    let parsed: ChangeGroupIdArguments = decode_tool_arguments(arguments)?;
    to_compact_json_value(state.core().finish_change_group(&parsed.change_group_id)?)
}

/// Executes `get_active_schema`.
pub(super) fn execute_get_active_schema(
    state: &ServerState,
    arguments: &JsonValue,
) -> Result<JsonValue, ServerError> {
    validation::ensure_empty_arguments(arguments)?;
    to_compact_json_value(state.core().get_active_schema()?)
}

/// Executes `get_change_group`.
pub(super) fn execute_get_change_group(
    state: &ServerState,
    arguments: JsonValue,
) -> Result<JsonValue, ServerError> {
    let parsed: ChangeGroupIdArguments = decode_tool_arguments(arguments)?;
    to_compact_json_value(state.core().get_change_group(&parsed.change_group_id)?)
}

/// Executes `get_entity`.
pub(super) fn execute_get_entity(
    state: &ServerState,
    arguments: JsonValue,
) -> Result<JsonValue, ServerError> {
    let parsed: EntityIdArguments = decode_tool_arguments(arguments)?;
    let detail = state.core().get_entity(&parsed.entity_id)?;
    to_compact_json_value(detail)
}

/// Executes `get_file_preview` (read-only Tier B vault file, folder, or `.nom` entity preview).
pub(super) fn execute_get_file_preview(
    state: &ServerState,
    arguments: JsonValue,
) -> Result<JsonValue, ServerError> {
    let parsed: RelativePathArguments = decode_tool_arguments(arguments)?;
    let preview = state
        .core()
        .inspect_vault_file_preview(&parsed.relative_path)?;
    to_compact_json_value(preview)
}

/// Executes `get_vault_file_tags` (read-only hierarchical XMP image tags for one vault image).
pub(super) fn execute_get_vault_file_tags(
    state: &ServerState,
    arguments: JsonValue,
) -> Result<JsonValue, ServerError> {
    let parsed: RelativePathArguments = decode_tool_arguments(arguments)?;
    let detail = state.core().get_vault_file_tags(&parsed.relative_path)?;
    to_compact_json_value(detail)
}

/// Executes `list_vault_file_tags` (read-only indexed vault image tags and rolled-up counts).
pub(super) fn execute_list_vault_file_tags(
    state: &ServerState,
    arguments: JsonValue,
) -> Result<JsonValue, ServerError> {
    validation::ensure_no_null_object_keys(
        &arguments,
        &["folderPrefix", "includeUntagged", "tagPrefix"],
    )?;
    let parsed: ListVaultFileTagsArguments = decode_tool_arguments(arguments)?;
    let filter = VaultFileTagFilterDto {
        folder_prefix: parsed.folder_prefix,
        include_untagged: parsed.include_untagged,
        tag_prefix: parsed.tag_prefix,
    };
    let listing = state.core().list_vault_file_tags(&filter)?;
    to_compact_json_value(listing)
}

/// Executes `set_vault_file_tags` (replaces hierarchical XMP tags on one vault image).
pub(super) fn execute_set_vault_file_tags(
    state: &ServerState,
    arguments: JsonValue,
) -> Result<JsonValue, ServerError> {
    let parsed: SetVaultFileTagsArguments = decode_tool_arguments(arguments)?;
    let detail = state
        .core()
        .set_vault_file_tags(&parsed.relative_path, &parsed.tags)?;
    to_compact_json_value(detail)
}

/// Executes `get_history_snapshot`, omitting redundant `bytesBase64` when `isUtf8` is true.
pub(super) fn execute_get_history_snapshot(
    state: &ServerState,
    arguments: JsonValue,
) -> Result<JsonValue, ServerError> {
    let parsed: HistoryEntryIdArguments = decode_tool_arguments(arguments)?;
    let snapshot = state.core().get_history_snapshot(&parsed.entry_id)?;
    let is_utf8 = snapshot.is_utf8;
    let mut value = to_json_value(snapshot)?;
    if is_utf8 {
        if let Some(object) = value.as_object_mut() {
            object.remove("bytesBase64");
        }
    }
    Ok(value)
}

/// Executes `get_index_health`.
pub(super) fn execute_get_index_health(
    state: &ServerState,
    arguments: &JsonValue,
) -> Result<JsonValue, ServerError> {
    validation::ensure_empty_arguments(arguments)?;
    to_json_value(state.core().get_index_health()?)
}

/// Executes `get_link_graph`.
pub(super) fn execute_get_link_graph(
    state: &ServerState,
    arguments: JsonValue,
) -> Result<JsonValue, ServerError> {
    validation::ensure_no_null_object_keys(&arguments, &["includeOrphans"])?;
    let request: LinkGraphRequestDto = decode_tool_arguments_strict(
        arguments,
        &[
            "centerEntityId",
            "direction",
            "includeOrphans",
            "maxHops",
            "maxNodes",
            "selectFields",
        ],
    )?;
    to_json_value(state.core().get_link_graph(request)?)
}

/// Executes `get_runtime_status`.
pub(super) fn execute_get_runtime_status(
    state: &ServerState,
    arguments: &JsonValue,
) -> Result<JsonValue, ServerError> {
    validation::ensure_empty_arguments(arguments)?;
    to_json_value(state.get_runtime_status()?)
}

/// Executes `get_settings`, reading the full multi-tier settings snapshot (read-only).
pub(super) fn execute_get_settings(
    state: &ServerState,
    arguments: &JsonValue,
) -> Result<JsonValue, ServerError> {
    validation::ensure_empty_arguments(arguments)?;
    to_compact_json_value(state.core().get_settings()?)
}

/// Executes `get_sync_conflict` (read-only inspection).
pub(super) fn execute_get_sync_conflict(
    state: &ServerState,
    arguments: JsonValue,
) -> Result<JsonValue, ServerError> {
    let parsed: SyncConflictIdArguments = decode_tool_arguments(arguments)?;
    to_json_value(state.core().get_sync_conflict(&parsed.conflict_id)?)
}

/// Executes `get_sync_rules_for`.
pub(super) fn execute_get_sync_rules_for(
    state: &ServerState,
    arguments: JsonValue,
) -> Result<JsonValue, ServerError> {
    let parsed: RelativePathArguments = decode_tool_arguments(arguments)?;
    to_json_value(state.core().get_sync_rules_for(&parsed.relative_path)?)
}

/// Executes `get_sync_status` (read-only status snapshot).
pub(super) fn execute_get_sync_status(
    state: &ServerState,
    arguments: &JsonValue,
) -> Result<JsonValue, ServerError> {
    validation::ensure_empty_arguments(arguments)?;
    to_json_value(state.core().get_sync_status()?)
}

/// Executes `insert_block_after`.
pub(super) fn execute_insert_block_after(
    state: &ServerState,
    arguments: JsonValue,
) -> Result<JsonValue, ServerError> {
    validation::ensure_allowed_object_keys(
        &arguments,
        &[
            "afterBlockId",
            "block",
            "changeGroupId",
            "dryRun",
            "entityId",
            "expectedRevision",
        ],
    )?;
    if let Some(block) = arguments.get("block") {
        validation::ensure_block_object_keys(
            block,
            &["attributes", "children", "directive", "id"],
            1,
        )?;
    }
    let request: InsertBlockAfterRequestDto = decode_tool_arguments(arguments)?;
    to_compact_json_value(state.core().insert_block_after(request)?)
}

/// Executes `invoke_plugin_command`, enforcing JSON-object `payload` and object `structuredContent`.
pub(super) fn execute_invoke_plugin_command(
    state: &ServerState,
    arguments: JsonValue,
) -> Result<JsonValue, ServerError> {
    validation::ensure_no_null_object_keys(&arguments, &["payload"])?;
    let parsed: InvokePluginArguments = decode_tool_arguments(arguments)?;
    let payload = match parsed.payload {
        None => JsonValue::Object(JsonMap::new()),
        Some(value @ JsonValue::Object(_)) => value,
        Some(_) => return Err(validation::invalid_tool_arguments_error()),
    };
    let raw_output =
        state
            .core()
            .invoke_plugin_command(&parsed.plugin_id, &parsed.command, &payload)?;
    Ok(normalize_plugin_command_output(raw_output))
}

/// Executes `list_document_history`.
pub(super) fn execute_list_document_history(
    state: &ServerState,
    arguments: JsonValue,
) -> Result<JsonValue, ServerError> {
    let request: ListDocumentHistoryRequestDto = decode_tool_arguments_strict(
        arguments,
        &["changeGroupId", "entityId", "limit", "relativePath"],
    )?;
    to_json_value(state.core().list_document_history(request)?)
}

/// Executes `list_entities`, clamping `limit` to `1..=MAX_SEARCH_RESULTS` (default `50`) and
/// returning backward-compatible `entities` alongside pagination metadata.
pub(super) fn execute_list_entities(
    state: &ServerState,
    arguments: JsonValue,
) -> Result<JsonValue, ServerError> {
    let allowed_keys = [
        "blockDirective",
        "blockFieldName",
        "blockFieldValue",
        "cursor",
        "directive",
        "entityFieldName",
        "entityFieldPrefix",
        "entityFieldValue",
        "limit",
        "offset",
        "searchQuery",
    ];
    validation::ensure_allowed_object_keys(&arguments, &allowed_keys)?;
    validation::ensure_no_null_object_keys(&arguments, &allowed_keys)?;
    let mut filter: EntityFilterDto = decode_tool_arguments(arguments)?;
    filter.limit = Some(
        filter
            .limit
            .unwrap_or(DEFAULT_MCP_LIST_ENTITIES_LIMIT)
            .clamp(1, MAX_SEARCH_RESULTS),
    );
    let page = state.core().list_entities_page(filter)?;
    let mut payload = JsonMap::with_capacity(7);
    payload.insert("entities".to_owned(), to_json_value(page.items)?);
    payload.insert("totalCount".to_owned(), json!(page.total_count));
    payload.insert("limit".to_owned(), json!(page.limit));
    payload.insert("offset".to_owned(), json!(page.offset));
    payload.insert("hasMore".to_owned(), json!(page.has_more));
    payload.insert("nextOffset".to_owned(), json!(page.next_offset));
    payload.insert("nextCursor".to_owned(), json!(page.next_cursor));
    Ok(JsonValue::Object(payload))
}

/// Executes `list_folders`.
pub(super) fn execute_list_folders(
    state: &ServerState,
    arguments: &JsonValue,
) -> Result<JsonValue, ServerError> {
    validation::ensure_empty_arguments(arguments)?;
    let folders = state.core().list_folders()?;
    Ok(json!({ "folders": folders }))
}

/// Executes `list_plugins`.
pub(super) fn execute_list_plugins(
    state: &ServerState,
    arguments: &JsonValue,
) -> Result<JsonValue, ServerError> {
    validation::ensure_empty_arguments(arguments)?;
    let plugins = state.core().list_plugins()?;
    let mut payload = JsonMap::with_capacity(1);
    payload.insert("plugins".to_owned(), to_compact_json_value(plugins)?);
    Ok(JsonValue::Object(payload))
}

/// Executes `list_sync_conflicts` (read-only listing).
pub(super) fn execute_list_sync_conflicts(
    state: &ServerState,
    arguments: &JsonValue,
) -> Result<JsonValue, ServerError> {
    validation::ensure_empty_arguments(arguments)?;
    let conflicts = state.core().list_sync_conflicts()?;
    let mut payload = JsonMap::with_capacity(1);
    payload.insert("conflicts".to_owned(), to_json_value(conflicts)?);
    Ok(JsonValue::Object(payload))
}

/// Executes `list_vault_files`, returning full compatibility mode when no pagination or folder
/// filter parameters are supplied, or a paginated slice with continuation metadata otherwise.
pub(super) fn execute_list_vault_files(
    state: &ServerState,
    arguments: JsonValue,
) -> Result<JsonValue, ServerError> {
    let allowed_keys = ["cursor", "folderPrefix", "limit", "offset", "recursive"];
    validation::ensure_allowed_object_keys(&arguments, &allowed_keys)?;
    validation::ensure_no_null_object_keys(&arguments, &allowed_keys)?;
    let filter: VaultFileFilterDto = decode_tool_arguments(arguments)?;
    let has_pagination_or_scope = filter.limit.is_some()
        || filter.offset.is_some()
        || filter.cursor.is_some()
        || filter.folder_prefix.is_some()
        || filter.recursive.is_some();
    if !has_pagination_or_scope {
        let files = state.core().list_vault_files()?;
        let total_count = files.len();
        let mut payload = JsonMap::with_capacity(5);
        payload.insert("files".to_owned(), to_compact_json_value(files)?);
        payload.insert("totalCount".to_owned(), json!(total_count));
        payload.insert("hasMore".to_owned(), json!(false));
        payload.insert("nextOffset".to_owned(), JsonValue::Null);
        payload.insert("nextCursor".to_owned(), JsonValue::Null);
        return Ok(JsonValue::Object(payload));
    }

    let page = state.core().list_vault_files_page(filter)?;
    let mut payload = JsonMap::with_capacity(7);
    payload.insert("files".to_owned(), to_compact_json_value(page.items)?);
    payload.insert("totalCount".to_owned(), json!(page.total_count));
    payload.insert("limit".to_owned(), json!(page.limit));
    payload.insert("offset".to_owned(), json!(page.offset));
    payload.insert("hasMore".to_owned(), json!(page.has_more));
    payload.insert("nextOffset".to_owned(), json!(page.next_offset));
    payload.insert("nextCursor".to_owned(), json!(page.next_cursor));
    Ok(JsonValue::Object(payload))
}

/// Executes `move_block`.
pub(super) fn execute_move_block(
    state: &ServerState,
    arguments: JsonValue,
) -> Result<JsonValue, ServerError> {
    let request: MoveBlockRequestDto = decode_tool_arguments_strict(
        arguments,
        &[
            "afterBlockId",
            "blockId",
            "changeGroupId",
            "dryRun",
            "entityId",
            "expectedRevision",
            "targetPosition",
        ],
    )?;
    to_compact_json_value(state.core().move_block(request)?)
}

/// Executes `move_entity`.
pub(super) fn execute_move_entity(
    state: &ServerState,
    arguments: JsonValue,
) -> Result<JsonValue, ServerError> {
    let parsed: MoveEntityArguments = decode_tool_arguments(arguments)?;
    let detail = state.core().move_entity(
        &parsed.entity_id,
        &parsed.new_relative_path,
        parsed.expected_revision.as_deref(),
    )?;
    to_json_value(detail)
}

/// Executes `move_vault_file`.
pub(super) fn execute_move_vault_file(
    state: &ServerState,
    arguments: JsonValue,
) -> Result<JsonValue, ServerError> {
    let parsed: MoveVaultFileArguments = decode_tool_arguments(arguments)?;
    let moved = state.core().move_vault_file(
        &parsed.old_relative_path,
        &parsed.new_relative_path,
        parsed.expected_revision.as_deref(),
    )?;
    to_json_value(moved)
}

/// Executes `open_vault`, returning a compact summary without unbounded file/entity arrays.
pub(super) fn execute_open_vault(
    state: &ServerState,
    arguments: JsonValue,
) -> Result<JsonValue, ServerError> {
    let parsed: OpenVaultArguments = decode_tool_arguments(arguments)?;
    let snapshot = state.open_vault(parsed.raw_path.as_deref(), parsed.seed_if_empty)?;
    let mut payload = JsonMap::with_capacity(6);
    payload.insert(
        "vaultPath".to_owned(),
        JsonValue::String(snapshot.vault_path),
    );
    payload.insert("stats".to_owned(), to_json_value(snapshot.stats)?);
    payload.insert(
        "indexHealth".to_owned(),
        to_json_value(snapshot.index_health)?,
    );
    payload.insert("entityCount".to_owned(), json!(snapshot.entities.len()));
    payload.insert("fileCount".to_owned(), json!(snapshot.files.len()));
    payload.insert("folderCount".to_owned(), json!(snapshot.folders.len()));
    Ok(JsonValue::Object(payload))
}

/// Executes `open_vault_file`.
pub(super) fn execute_open_vault_file(
    state: &ServerState,
    arguments: JsonValue,
) -> Result<JsonValue, ServerError> {
    let parsed: OpenVaultFileArguments = decode_tool_arguments(arguments)?;
    let opened = state
        .core()
        .open_vault_file(&parsed.relative_path, parsed.mime_type.as_deref())?;
    to_json_value(opened)
}

/// Executes `query_vault`.
pub(super) fn execute_query_vault(
    state: &ServerState,
    arguments: JsonValue,
) -> Result<JsonValue, ServerError> {
    validation::ensure_allowed_object_keys(
        &arguments,
        &[
            "filter",
            "pagination",
            "selectBlockFields",
            "selectFields",
            "sort",
            "target",
        ],
    )?;
    if let Some(filter) = arguments
        .as_object()
        .and_then(|object| object.get("filter"))
        .filter(|value| value.is_object())
    {
        validation::ensure_query_filter_keys(filter, 1)?;
    }
    validation::ensure_optional_nested_keys(
        &arguments,
        "pagination",
        &["cursor", "limit", "offset"],
    )?;
    validation::ensure_optional_array_object_keys(
        &arguments,
        "selectBlockFields",
        &["blockDirective", "fields"],
    )?;
    validation::ensure_optional_array_object_keys(
        &arguments,
        "sort",
        &["blockDirective", "by", "direction", "field"],
    )?;
    let query: VaultQueryDto = decode_tool_arguments(arguments)?;
    to_json_value(state.core().query_vault(query)?)
}

/// Executes `rebuild_index`.
pub(super) fn execute_rebuild_index(
    state: &ServerState,
    arguments: &JsonValue,
) -> Result<JsonValue, ServerError> {
    validation::ensure_empty_arguments(arguments)?;
    to_json_value(state.core().rebuild_index()?)
}

/// Executes `remove_entity_field`.
pub(super) fn execute_remove_entity_field(
    state: &ServerState,
    arguments: JsonValue,
) -> Result<JsonValue, ServerError> {
    let request: RemoveEntityFieldRequestDto = decode_tool_arguments_strict(
        arguments,
        &[
            "changeGroupId",
            "dryRun",
            "entityId",
            "expectedRevision",
            "field",
        ],
    )?;
    to_compact_json_value(state.core().remove_entity_field(request)?)
}

/// Executes `rename_folder`.
pub(super) fn execute_rename_folder(
    state: &ServerState,
    arguments: JsonValue,
) -> Result<JsonValue, ServerError> {
    let parsed: RenameFolderArguments = decode_tool_arguments(arguments)?;
    let renamed = state
        .core()
        .rename_folder(&parsed.old_relative_path, &parsed.new_name)?;
    to_json_value(renamed)
}

/// Executes `repair_index`.
pub(super) fn execute_repair_index(
    state: &ServerState,
    arguments: JsonValue,
) -> Result<JsonValue, ServerError> {
    let parsed: RepairIndexArguments = decode_tool_arguments(arguments)?;
    to_json_value(state.core().repair_index(parsed.force_rebuild)?)
}

/// Executes `restore_document_version`.
pub(super) fn execute_restore_version(
    state: &ServerState,
    arguments: JsonValue,
) -> Result<JsonValue, ServerError> {
    let request: RestoreDocumentVersionRequestDto =
        decode_tool_arguments_strict(arguments, &["entryId", "expectedRevision"])?;
    to_json_value(state.core().restore_document_version(request)?)
}

/// Executes `save_entity`.
pub(super) fn execute_save_entity(
    state: &ServerState,
    arguments: JsonValue,
) -> Result<JsonValue, ServerError> {
    validation::ensure_save_entity_file_keys(&arguments)?;
    let parsed: SaveEntityArguments = decode_tool_arguments(arguments)?;
    let detail = state.core().save_entity_in_group(
        parsed.file,
        &parsed.expected_revision,
        parsed.change_group_id.as_deref(),
    )?;
    to_json_value(detail)
}

/// Executes `save_raw_nom`.
pub(super) fn execute_save_raw_nom(
    state: &ServerState,
    arguments: JsonValue,
) -> Result<JsonValue, ServerError> {
    let parsed: SaveRawNomArguments = decode_tool_arguments(arguments)?;
    let detail = state.core().save_raw_nom(
        &parsed.entity_id,
        &parsed.raw_source,
        &parsed.expected_revision,
    )?;
    to_json_value(detail)
}

/// Executes `save_raw_text_file`.
pub(super) fn execute_save_raw_text_file(
    state: &ServerState,
    arguments: JsonValue,
) -> Result<JsonValue, ServerError> {
    let parsed: SaveRawTextArguments = decode_tool_arguments(arguments)?;
    let saved = state.core().save_raw_text_file(
        &parsed.relative_path,
        &parsed.content,
        &parsed.expected_revision,
    )?;
    to_json_value(saved)
}

/// Executes `set_entity_field`.
pub(super) fn execute_set_entity_field(
    state: &ServerState,
    arguments: JsonValue,
) -> Result<JsonValue, ServerError> {
    validation::ensure_allowed_object_keys(
        &arguments,
        &[
            "changeGroupId",
            "dryRun",
            "entityId",
            "expectedRevision",
            "field",
            "value",
        ],
    )?;
    validation::ensure_optional_array_object_keys(&arguments, "value", &["kind", "value"])?;
    let request: SetEntityFieldRequestDto = decode_tool_arguments(arguments)?;
    to_compact_json_value(state.core().set_entity_field(request)?)
}

/// Executes `update_block`.
pub(super) fn execute_update_block(
    state: &ServerState,
    arguments: JsonValue,
) -> Result<JsonValue, ServerError> {
    validation::ensure_allowed_object_keys(
        &arguments,
        &[
            "blockId",
            "changeGroupId",
            "changes",
            "dryRun",
            "entityId",
            "expectedRevision",
        ],
    )?;
    validation::ensure_update_block_changes_keys(&arguments)?;
    let request: UpdateBlockRequestDto = decode_tool_arguments(arguments)?;
    to_compact_json_value(state.core().update_block(request)?)
}

/// Wraps a sanitized [`ServerError`] into an MCP `2026-07-28` `CallToolResult` with `isError: true`.
pub(super) fn tool_error(error: &ServerError) -> JsonValue {
    let envelope = match error {
        ServerError::Core(core_error) => ErrorEnvelopeDto::from_core_error(core_error),
        _ => ErrorEnvelopeDto::new(error.code(), error.sanitized_message()),
    };
    let text_message = match error {
        ServerError::Core(CoreError::RevisionConflict { .. }) => format!(
            "{} Re-read the target document or file to obtain the latest revision before retrying.",
            envelope.message
        ),
        _ => envelope.message.clone(),
    };
    let structured = serde_json::to_value(&envelope).unwrap_or_else(|_| {
        json!({
            "code": error.code(),
            "message": envelope.message,
        })
    });
    let mut fields = JsonMap::with_capacity(5);
    fields.insert(
        "content".to_owned(),
        json!([{ "type": "text", "text": text_message }]),
    );
    fields.insert("structuredContent".to_owned(), structured);
    fields.insert("isError".to_owned(), JsonValue::Bool(true));
    build_complete_result(fields)
}

/// Wraps an owned structured JSON payload into an MCP `2026-07-28` `CallToolResult` with a concise
/// one-line text summary in `content[0].text` (avoiding payload duplication).
pub(super) fn tool_success(tool_name: &str, structured: JsonValue) -> JsonValue {
    let mut text_block = JsonMap::with_capacity(2);
    text_block.insert("type".to_owned(), JsonValue::String("text".to_owned()));
    text_block.insert(
        "text".to_owned(),
        JsonValue::String(format!("Completed {tool_name}.")),
    );

    let mut fields = JsonMap::with_capacity(5);
    fields.insert(
        "content".to_owned(),
        JsonValue::Array(vec![JsonValue::Object(text_block)]),
    );
    fields.insert("structuredContent".to_owned(), structured);
    fields.insert("isError".to_owned(), JsonValue::Bool(false));
    build_complete_result(fields)
}

/// Deserializes tool arguments into `T`, returning a sanitized [`ServerError`] on schema mismatch.
fn decode_tool_arguments<T: DeserializeOwned>(arguments: JsonValue) -> Result<T, ServerError> {
    serde_json::from_value(arguments).map_err(|_| validation::invalid_tool_arguments_error())
}

/// Validates top-level keys against `allowed_keys` before deserializing shared protocol DTOs.
fn decode_tool_arguments_strict<T: DeserializeOwned>(
    arguments: JsonValue,
    allowed_keys: &[&str],
) -> Result<T, ServerError> {
    validation::ensure_allowed_object_keys(&arguments, allowed_keys)?;
    decode_tool_arguments(arguments)
}

/// Default value for `open_vault.seedIfEmpty` when omitted from MCP arguments.
const fn default_seed_if_empty() -> bool {
    true
}

/// Ensures `invoke_plugin_command` output is always a JSON object for `CallToolResult.structuredContent`.
fn normalize_plugin_command_output(output: JsonValue) -> JsonValue {
    match output {
        JsonValue::Object(_) => output,
        other => json!({ "result": other }),
    }
}

/// Serializes any DTO into a compact MCP `serde_json::Value` omitting `null` and empty `[]` fields.
fn to_compact_json_value<T: serde::Serialize>(value: T) -> Result<JsonValue, ServerError> {
    let mut encoded = to_json_value(value)?;
    compact_mcp_json(&mut encoded);
    Ok(encoded)
}

/// Serializes any DTO into a `serde_json::Value`.
fn to_json_value<T: serde::Serialize>(value: T) -> Result<JsonValue, ServerError> {
    serde_json::to_value(value).map_err(|_| ServerError::StateUnavailable)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn compact_mcp_json_strips_nulls_and_empty_arrays_while_preserving_current_revision_null() {
        let mut payload = json!({
            "code": "revision_conflict",
            "currentRevision": null,
            "affectedBlock": null,
            "diagnostics": [],
            "nested": {
                "description": null,
                "enumValues": [],
                "kept": "value",
                "items": [{ "empty": [], "missing": null, "ok": true }]
            }
        });
        compact_mcp_json(&mut payload);
        assert_eq!(
            payload,
            json!({
                "code": "revision_conflict",
                "currentRevision": null,
                "nested": {
                    "kept": "value",
                    "items": [{ "ok": true }]
                }
            })
        );
    }

    #[test]
    fn normalize_plugin_command_output_guarantees_json_object_structured_content() {
        let existing = json!({ "pages": 3 });
        assert_eq!(normalize_plugin_command_output(existing.clone()), existing);
        assert_eq!(
            normalize_plugin_command_output(JsonValue::Null),
            json!({ "result": null })
        );
        assert_eq!(
            normalize_plugin_command_output(json!([1, 2])),
            json!({ "result": [1, 2] })
        );
        assert_eq!(
            normalize_plugin_command_output(json!("done")),
            json!({ "result": "done" })
        );
    }
}
