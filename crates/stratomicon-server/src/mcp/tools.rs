// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Entity-blind MCP `2026-07-28` tool schema catalog and tool execution dispatch over [`ServerState`].
//!
//! Privileged user trust mutations (`set_global_wasm_enabled`, `set_plugin_wasm_approval`,
//! `set_plugin_host_permissions`, plugin enablement, external plugin policy, and config writes)
//! are intentionally excluded from the MCP tool surface so AI agents cannot weaken host trust boundaries.

use std::sync::OnceLock;

use serde::de::DeserializeOwned;
use serde::Deserialize;
use serde_json::{json, Map as JsonMap, Value as JsonValue};
use stratomicon_core::MAX_SEARCH_RESULTS;
use stratomicon_protocol::{CreateEntityRequestDto, EntityFilterDto, NomFileDto};

use crate::error::{McpRpcError, ServerError, JSONRPC_INVALID_PARAMS};
use crate::mcp::protocol::build_complete_result;
use crate::state::ServerState;

/// Cached lexicographically sorted catalog of static MCP tool schema definitions.
static TOOL_DEFINITIONS: OnceLock<Vec<JsonValue>> = OnceLock::new();

/// Arguments for `delete_entity` and `get_entity`.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct EntityIdArguments {
    entity_id: String,
}

/// Arguments for `invoke_plugin_command`.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct InvokePluginArguments {
    command: String,
    payload: Option<JsonValue>,
    plugin_id: String,
}

/// Arguments for `move_entity`.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct MoveEntityArguments {
    entity_id: String,
    new_relative_path: String,
}

/// Arguments for `move_vault_file`.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct MoveVaultFileArguments {
    new_relative_path: String,
    old_relative_path: String,
}

/// Arguments for `open_vault`.
#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct OpenVaultArguments {
    raw_path: Option<String>,
    seed_if_empty: Option<bool>,
}

/// Arguments for `open_vault_file`.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct OpenVaultFileArguments {
    mime_type: Option<String>,
    relative_path: String,
}

/// Arguments for tools accepting a single `relativePath`.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RelativePathArguments {
    relative_path: String,
}

/// Arguments for `rename_folder`.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RenameFolderArguments {
    new_name: String,
    old_relative_path: String,
}

/// Arguments for `save_entity`.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SaveEntityArguments {
    file: NomFileDto,
}

/// Arguments for `save_raw_nom`.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SaveRawNomArguments {
    entity_id: String,
    raw_source: String,
}

/// Arguments for `save_raw_text_file`.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SaveRawTextArguments {
    content: String,
    relative_path: String,
}

/// Executes one named MCP tool against [`ServerState`] and returns a `CallToolResult` JSON value.
///
/// Unknown tool names return `Err(McpRpcError { code: JSONRPC_INVALID_PARAMS, .. })`. Domain
/// and argument validation failures for known tools return `Ok(CallToolResult { isError: true, ... })`.
pub(crate) fn call_tool(
    state: &ServerState,
    tool_name: &str,
    arguments: JsonValue,
) -> Result<JsonValue, McpRpcError> {
    let mcp_state = state.as_mcp();
    let outcome = match tool_name {
        "create_entity" => execute_create_entity(&mcp_state, arguments),
        "create_folder" => execute_create_folder(&mcp_state, arguments),
        "delete_entity" => execute_delete_entity(&mcp_state, arguments),
        "get_active_schema" => execute_get_active_schema(&mcp_state, &arguments),
        "get_config" => execute_get_config(&mcp_state, &arguments),
        "get_entity" => execute_get_entity(&mcp_state, arguments),
        "get_runtime_status" => execute_get_runtime_status(&mcp_state, &arguments),
        "get_sync_rules_for" => execute_get_sync_rules_for(&mcp_state, arguments),
        "invoke_plugin_command" => execute_invoke_plugin_command(&mcp_state, arguments),
        "list_entities" => execute_list_entities(&mcp_state, arguments),
        "list_folders" => execute_list_folders(&mcp_state, &arguments),
        "list_plugins" => execute_list_plugins(&mcp_state, &arguments),
        "list_vault_files" => execute_list_vault_files(&mcp_state, &arguments),
        "move_entity" => execute_move_entity(&mcp_state, arguments),
        "move_vault_file" => execute_move_vault_file(&mcp_state, arguments),
        "open_vault" => execute_open_vault(&mcp_state, arguments),
        "open_vault_file" => execute_open_vault_file(&mcp_state, arguments),
        "rebuild_index" => execute_rebuild_index(&mcp_state, &arguments),
        "rename_folder" => execute_rename_folder(&mcp_state, arguments),
        "save_entity" => execute_save_entity(&mcp_state, arguments),
        "save_raw_nom" => execute_save_raw_nom(&mcp_state, arguments),
        "save_raw_text_file" => execute_save_raw_text_file(&mcp_state, arguments),
        _ => {
            return Err(McpRpcError::new(
                JSONRPC_INVALID_PARAMS,
                "Requested MCP tool was not found.",
            ));
        }
    };

    Ok(match outcome {
        Ok(structured) => tool_success(structured),
        Err(error) => tool_error(&error),
    })
}

/// Returns the cached lexicographically sorted catalog of MCP tool definitions.
#[must_use]
pub(crate) fn list_tool_definitions() -> &'static [JsonValue] {
    TOOL_DEFINITIONS.get_or_init(build_tool_definitions)
}

/// Builds the complete static list of 22 MCP tool schema definitions sorted ascending by `name`.
fn build_tool_definitions() -> Vec<JsonValue> {
    let mut definitions = Vec::with_capacity(22);
    definitions.extend(entity_read_tool_definitions());
    definitions.extend(entity_write_tool_definitions());
    definitions.extend(entity_mutation_tool_definitions());
    definitions.extend(vault_and_folder_tool_definitions());
    definitions.extend(vault_file_tool_definitions());
    definitions.extend(plugin_and_sync_tool_definitions());
    definitions.sort_unstable_by(|left, right| {
        let left_name = left.get("name").and_then(JsonValue::as_str).unwrap_or("");
        let right_name = right.get("name").and_then(JsonValue::as_str).unwrap_or("");
        left_name.cmp(right_name)
    });
    definitions
}

/// Deserializes tool arguments into `T`, returning a sanitized [`ServerError`] on schema mismatch.
fn decode_tool_arguments<T: DeserializeOwned>(arguments: JsonValue) -> Result<T, ServerError> {
    serde_json::from_value(arguments).map_err(|_| ServerError::BadRequest {
        code: "invalid_tool_arguments",
        message: "Tool arguments do not match the declared input schema.",
    })
}

/// Enforces `additionalProperties: false` for zero-parameter tools.
fn ensure_empty_arguments(arguments: &JsonValue) -> Result<(), ServerError> {
    if arguments.as_object().is_some_and(JsonMap::is_empty) {
        return Ok(());
    }
    Err(ServerError::BadRequest {
        code: "invalid_tool_arguments",
        message: "Tool arguments do not match the declared input schema.",
    })
}

/// Tool schema definitions covering `.nom` entity raw save, move, and deletion.
fn entity_mutation_tool_definitions() -> Vec<JsonValue> {
    vec![
        json!({
            "name": "save_raw_nom",
            "title": "Save raw NOM source",
            "description": "Parse and save raw NOM Base 1.0.0 plain text directly while enforcing matching entity ID and directive. Layer 2 diagnostics are returned non-blockingly.",
            "inputSchema": {
                "type": "object",
                "required": ["entityId", "rawSource"],
                "properties": {
                    "entityId": { "type": "string" },
                    "rawSource": { "type": "string" }
                }
            },
            "annotations": { "readOnlyHint": false, "destructiveHint": false, "idempotentHint": true, "openWorldHint": false }
        }),
        json!({
            "name": "move_entity",
            "title": "Move entity",
            "description": "Move or rename a .nom file on disk, updating its filename-derived title and live link references while preserving its stable 10-character Base62 entity ID.",
            "inputSchema": {
                "type": "object",
                "required": ["entityId", "newRelativePath"],
                "properties": {
                    "entityId": { "type": "string" },
                    "newRelativePath": { "type": "string" }
                }
            },
            "annotations": { "readOnlyHint": false, "destructiveHint": false, "idempotentHint": false, "openWorldHint": false }
        }),
        json!({
            "name": "delete_entity",
            "title": "Delete entity",
            "description": "Delete a .nom entity from disk and remove it from the disposable SQLite index.",
            "inputSchema": {
                "type": "object",
                "required": ["entityId"],
                "properties": {
                    "entityId": { "type": "string" }
                }
            },
            "annotations": { "readOnlyHint": false, "destructiveHint": true, "idempotentHint": false, "openWorldHint": false }
        }),
    ]
}

/// Tool schema definitions covering active schema introspection, entity listing, retrieval, and index rebuild.
fn entity_read_tool_definitions() -> Vec<JsonValue> {
    vec![
        json!({
            "name": "get_active_schema",
            "title": "Get active schema",
            "description": "Return the read-only active STRAT-RULESET 0.5.0 schema (entity rules, block rules, sub-block rules, field types, defaults, and bounds) compiled from all active plugins.",
            "inputSchema": { "type": "object", "additionalProperties": false },
            "annotations": { "readOnlyHint": true, "destructiveHint": false, "idempotentHint": true, "openWorldHint": false }
        }),
        json!({
            "name": "list_entities",
            "title": "List entities",
            "description": "Search and filter indexed .nom entities by directive, entity field, block directive, block field, or full-text search query.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "blockDirective": { "type": "string" },
                    "blockFieldName": { "type": "string" },
                    "blockFieldValue": { "type": "string" },
                    "directive": { "type": "string" },
                    "entityFieldName": { "type": "string" },
                    "entityFieldValue": { "type": "string" },
                    "limit": { "type": "integer", "minimum": 1, "maximum": 200 },
                    "searchQuery": { "type": "string" }
                }
            },
            "annotations": { "readOnlyHint": true, "destructiveHint": false, "idempotentHint": true, "openWorldHint": false }
        }),
        json!({
            "name": "get_entity",
            "title": "Get entity",
            "description": "Fetch a .nom entity by stable 10-character Base62 ID including its Layer 1 NOM Base 1.0.0 AST, raw .nom source, outgoing links, incoming backlinks, and Layer 2 validation report.",
            "inputSchema": {
                "type": "object",
                "required": ["entityId"],
                "properties": {
                    "entityId": { "type": "string" }
                }
            },
            "annotations": { "readOnlyHint": true, "destructiveHint": false, "idempotentHint": true, "openWorldHint": false }
        }),
        json!({
            "name": "rebuild_index",
            "title": "Rebuild SQLite index",
            "description": "Delete and rebuild the disposable SQLite index from canonical .nom files on disk.",
            "inputSchema": { "type": "object", "additionalProperties": false },
            "annotations": { "readOnlyHint": false, "destructiveHint": false, "idempotentHint": true, "openWorldHint": false }
        }),
    ]
}

/// Tool schema definitions covering `.nom` entity creation and structured saving.
fn entity_write_tool_definitions() -> Vec<JsonValue> {
    vec![
        json!({
            "name": "create_entity",
            "title": "Create entity",
            "description": "Create a new Layer-1-valid .nom entity in the open vault. Query get_active_schema first to inspect active entity directives, required fields, and block rules. The .nom filename stem is the display title.",
            "inputSchema": {
                "type": "object",
                "required": ["directive", "title"],
                "properties": {
                    "blocks": {
                        "type": "array",
                        "description": "Optional ordered Top-Level NomBlockDto objects."
                    },
                    "directive": {
                        "type": "string",
                        "description": "Root entity directive name (for example from get_active_schema)."
                    },
                    "fields": {
                        "type": "array",
                        "description": "Optional direct Entity NomFieldDto statements."
                    },
                    "relativePath": {
                        "type": "string",
                        "description": "Optional explicit relative .nom path whose filename stem becomes the display title."
                    },
                    "title": {
                        "type": "string",
                        "description": "Desired filename stem when relativePath is omitted."
                    }
                }
            },
            "annotations": { "readOnlyHint": false, "destructiveHint": false, "idempotentHint": false, "openWorldHint": false }
        }),
        json!({
            "name": "save_entity",
            "title": "Save entity",
            "description": "Validate, reconcile NOM Sync timestamps/tombstones, serialize, and persist a structured NOM Base 1.0.0 NomFileDto AST to disk and update the SQLite index. Use move_entity to rename an entity.",
            "inputSchema": {
                "type": "object",
                "required": ["file"],
                "properties": {
                    "file": {
                        "type": "object",
                        "required": ["entity"],
                        "properties": {
                            "deleted": { "type": "array" },
                            "entity": {
                                "type": "object",
                                "required": ["id", "directive"],
                                "properties": {
                                    "blocks": { "type": "array" },
                                    "directive": { "type": "string" },
                                    "fields": { "type": "array" },
                                    "id": { "type": "string" },
                                    "modified": { "type": ["string", "null"] }
                                }
                            },
                            "nomVersion": { "type": "string" }
                        }
                    }
                }
            },
            "annotations": { "readOnlyHint": false, "destructiveHint": false, "idempotentHint": true, "openWorldHint": false }
        }),
    ]
}

/// Executes `create_entity`.
fn execute_create_entity(
    state: &ServerState,
    arguments: JsonValue,
) -> Result<JsonValue, ServerError> {
    let request: CreateEntityRequestDto = decode_tool_arguments(arguments)?;
    let detail = state.core().create_entity(request)?;
    to_json_value(detail)
}

/// Executes `create_folder`.
fn execute_create_folder(
    state: &ServerState,
    arguments: JsonValue,
) -> Result<JsonValue, ServerError> {
    let parsed: RelativePathArguments = decode_tool_arguments(arguments)?;
    let folders = state.core().create_folder(&parsed.relative_path)?;
    Ok(json!({ "folders": folders }))
}

/// Executes `delete_entity`.
fn execute_delete_entity(
    state: &ServerState,
    arguments: JsonValue,
) -> Result<JsonValue, ServerError> {
    let parsed: EntityIdArguments = decode_tool_arguments(arguments)?;
    let index_stats = state.core().delete_entity(&parsed.entity_id)?;
    to_json_value(index_stats)
}

/// Executes `get_active_schema`.
fn execute_get_active_schema(
    state: &ServerState,
    arguments: &JsonValue,
) -> Result<JsonValue, ServerError> {
    ensure_empty_arguments(arguments)?;
    to_json_value(state.core().get_active_schema()?)
}

/// Executes `get_config`.
fn execute_get_config(
    state: &ServerState,
    arguments: &JsonValue,
) -> Result<JsonValue, ServerError> {
    ensure_empty_arguments(arguments)?;
    to_json_value(state.core().get_config()?)
}

/// Executes `get_entity`.
fn execute_get_entity(state: &ServerState, arguments: JsonValue) -> Result<JsonValue, ServerError> {
    let parsed: EntityIdArguments = decode_tool_arguments(arguments)?;
    let detail = state.core().get_entity(&parsed.entity_id)?;
    to_json_value(detail)
}

/// Executes `get_runtime_status`.
fn execute_get_runtime_status(
    state: &ServerState,
    arguments: &JsonValue,
) -> Result<JsonValue, ServerError> {
    ensure_empty_arguments(arguments)?;
    to_json_value(state.get_runtime_status()?)
}

/// Executes `get_sync_rules_for`.
fn execute_get_sync_rules_for(
    state: &ServerState,
    arguments: JsonValue,
) -> Result<JsonValue, ServerError> {
    let parsed: RelativePathArguments = decode_tool_arguments(arguments)?;
    to_json_value(state.core().get_sync_rules_for(&parsed.relative_path)?)
}

/// Executes `invoke_plugin_command`, enforcing JSON-object `payload` and object `structuredContent`.
fn execute_invoke_plugin_command(
    state: &ServerState,
    arguments: JsonValue,
) -> Result<JsonValue, ServerError> {
    let has_explicit_null_payload = arguments
        .as_object()
        .and_then(|object| object.get("payload"))
        .is_some_and(JsonValue::is_null);
    if has_explicit_null_payload {
        return Err(ServerError::BadRequest {
            code: "invalid_tool_arguments",
            message: "Tool arguments do not match the declared input schema.",
        });
    }
    let parsed: InvokePluginArguments = decode_tool_arguments(arguments)?;
    let payload = match parsed.payload {
        None => JsonValue::Object(JsonMap::new()),
        Some(value @ JsonValue::Object(_)) => value,
        Some(_) => {
            return Err(ServerError::BadRequest {
                code: "invalid_tool_arguments",
                message: "Tool arguments do not match the declared input schema.",
            });
        }
    };
    let raw_output =
        state
            .core()
            .invoke_plugin_command(&parsed.plugin_id, &parsed.command, &payload)?;
    Ok(normalize_plugin_command_output(raw_output))
}

/// Executes `list_entities`, clamping `limit` to `1..=MAX_SEARCH_RESULTS` per schema bounds.
fn execute_list_entities(
    state: &ServerState,
    arguments: JsonValue,
) -> Result<JsonValue, ServerError> {
    let mut filter: EntityFilterDto = decode_tool_arguments(arguments)?;
    filter.limit = Some(
        filter
            .limit
            .unwrap_or(MAX_SEARCH_RESULTS)
            .clamp(1, MAX_SEARCH_RESULTS),
    );
    let entities = state.core().list_entities(filter)?;
    let mut payload = JsonMap::with_capacity(1);
    payload.insert("entities".to_owned(), to_json_value(entities)?);
    Ok(JsonValue::Object(payload))
}

/// Executes `list_folders`.
fn execute_list_folders(
    state: &ServerState,
    arguments: &JsonValue,
) -> Result<JsonValue, ServerError> {
    ensure_empty_arguments(arguments)?;
    let folders = state.core().list_folders()?;
    Ok(json!({ "folders": folders }))
}

/// Executes `list_plugins`.
fn execute_list_plugins(
    state: &ServerState,
    arguments: &JsonValue,
) -> Result<JsonValue, ServerError> {
    ensure_empty_arguments(arguments)?;
    let plugins = state.core().list_plugins()?;
    let mut payload = JsonMap::with_capacity(1);
    payload.insert("plugins".to_owned(), to_json_value(plugins)?);
    Ok(JsonValue::Object(payload))
}

/// Executes `list_vault_files`.
fn execute_list_vault_files(
    state: &ServerState,
    arguments: &JsonValue,
) -> Result<JsonValue, ServerError> {
    ensure_empty_arguments(arguments)?;
    let files = state.core().list_vault_files()?;
    let mut payload = JsonMap::with_capacity(1);
    payload.insert("files".to_owned(), to_json_value(files)?);
    Ok(JsonValue::Object(payload))
}

/// Executes `move_entity`.
fn execute_move_entity(
    state: &ServerState,
    arguments: JsonValue,
) -> Result<JsonValue, ServerError> {
    let parsed: MoveEntityArguments = decode_tool_arguments(arguments)?;
    let detail = state
        .core()
        .move_entity(&parsed.entity_id, &parsed.new_relative_path)?;
    to_json_value(detail)
}

/// Executes `move_vault_file`.
fn execute_move_vault_file(
    state: &ServerState,
    arguments: JsonValue,
) -> Result<JsonValue, ServerError> {
    let parsed: MoveVaultFileArguments = decode_tool_arguments(arguments)?;
    let moved = state
        .core()
        .move_vault_file(&parsed.old_relative_path, &parsed.new_relative_path)?;
    to_json_value(moved)
}

/// Executes `open_vault`.
fn execute_open_vault(state: &ServerState, arguments: JsonValue) -> Result<JsonValue, ServerError> {
    let parsed: OpenVaultArguments = decode_tool_arguments(arguments)?;
    let snapshot = state.open_vault(
        parsed.raw_path.as_deref(),
        parsed.seed_if_empty.unwrap_or(true),
    )?;
    to_json_value(snapshot)
}

/// Executes `open_vault_file`.
fn execute_open_vault_file(
    state: &ServerState,
    arguments: JsonValue,
) -> Result<JsonValue, ServerError> {
    let parsed: OpenVaultFileArguments = decode_tool_arguments(arguments)?;
    let opened = state
        .core()
        .open_vault_file(&parsed.relative_path, parsed.mime_type.as_deref())?;
    to_json_value(opened)
}

/// Executes `rebuild_index`.
fn execute_rebuild_index(
    state: &ServerState,
    arguments: &JsonValue,
) -> Result<JsonValue, ServerError> {
    ensure_empty_arguments(arguments)?;
    to_json_value(state.core().rebuild_index()?)
}

/// Executes `rename_folder`.
fn execute_rename_folder(
    state: &ServerState,
    arguments: JsonValue,
) -> Result<JsonValue, ServerError> {
    let parsed: RenameFolderArguments = decode_tool_arguments(arguments)?;
    let renamed = state
        .core()
        .rename_folder(&parsed.old_relative_path, &parsed.new_name)?;
    to_json_value(renamed)
}

/// Executes `save_entity`.
fn execute_save_entity(
    state: &ServerState,
    arguments: JsonValue,
) -> Result<JsonValue, ServerError> {
    let parsed: SaveEntityArguments = decode_tool_arguments(arguments)?;
    let detail = state.core().save_entity(parsed.file)?;
    to_json_value(detail)
}

/// Executes `save_raw_nom`.
fn execute_save_raw_nom(
    state: &ServerState,
    arguments: JsonValue,
) -> Result<JsonValue, ServerError> {
    let parsed: SaveRawNomArguments = decode_tool_arguments(arguments)?;
    let detail = state
        .core()
        .save_raw_nom(&parsed.entity_id, &parsed.raw_source)?;
    to_json_value(detail)
}

/// Executes `save_raw_text_file`.
fn execute_save_raw_text_file(
    state: &ServerState,
    arguments: JsonValue,
) -> Result<JsonValue, ServerError> {
    let parsed: SaveRawTextArguments = decode_tool_arguments(arguments)?;
    let saved = state
        .core()
        .save_raw_text_file(&parsed.relative_path, &parsed.content)?;
    to_json_value(saved)
}

/// Ensures `invoke_plugin_command` output is always a JSON object for `CallToolResult.structuredContent`.
fn normalize_plugin_command_output(output: JsonValue) -> JsonValue {
    match output {
        JsonValue::Object(_) => output,
        other => json!({ "result": other }),
    }
}

/// Tool schema definitions covering plugin inspection, plugin commands, and sync rules.
fn plugin_and_sync_tool_definitions() -> Vec<JsonValue> {
    vec![
        json!({
            "name": "list_plugins",
            "title": "List plugins",
            "description": "List all loaded core and external plugins with origin, risk classification, permissions, rulesets, handlers, and commands.",
            "inputSchema": { "type": "object", "additionalProperties": false },
            "annotations": { "readOnlyHint": true, "destructiveHint": false, "idempotentHint": true, "openWorldHint": false }
        }),
        json!({
            "name": "invoke_plugin_command",
            "title": "Invoke plugin command",
            "description": "Execute a declared sandboxed WASM plugin command under active trust policy and sandbox limits.",
            "inputSchema": {
                "type": "object",
                "required": ["pluginId", "command"],
                "properties": {
                    "command": { "type": "string" },
                    "payload": { "type": "object" },
                    "pluginId": { "type": "string" }
                }
            },
            "annotations": { "readOnlyHint": false, "destructiveHint": false, "idempotentHint": false, "openWorldHint": false }
        }),
        json!({
            "name": "get_sync_rules_for",
            "title": "Get sync rules",
            "description": "Resolve effective declarative sync rules for a vault-relative file path.",
            "inputSchema": {
                "type": "object",
                "required": ["relativePath"],
                "properties": {
                    "relativePath": { "type": "string" }
                }
            },
            "annotations": { "readOnlyHint": true, "destructiveHint": false, "idempotentHint": true, "openWorldHint": false }
        }),
    ]
}

/// Serializes any DTO into a `serde_json::Value`.
fn to_json_value<T: serde::Serialize>(value: T) -> Result<JsonValue, ServerError> {
    serde_json::to_value(value).map_err(|_| ServerError::StateUnavailable)
}

/// Wraps a sanitized [`ServerError`] into an MCP `2026-07-28` `CallToolResult` with `isError: true`.
fn tool_error(error: &ServerError) -> JsonValue {
    let message = error.sanitized_message();
    let mut fields = JsonMap::with_capacity(5);
    fields.insert(
        "content".to_owned(),
        json!([{ "type": "text", "text": message }]),
    );
    fields.insert(
        "structuredContent".to_owned(),
        json!({
            "code": error.code(),
            "message": message,
        }),
    );
    fields.insert("isError".to_owned(), JsonValue::Bool(true));
    build_complete_result(fields)
}

/// Wraps an owned structured JSON payload into an MCP `2026-07-28` `CallToolResult` without DOM cloning.
fn tool_success(structured: JsonValue) -> JsonValue {
    let serialized = serde_json::to_string(&structured).unwrap_or_else(|_| "{}".to_owned());
    let mut text_block = JsonMap::with_capacity(2);
    text_block.insert("type".to_owned(), JsonValue::String("text".to_owned()));
    text_block.insert("text".to_owned(), JsonValue::String(serialized));

    let mut fields = JsonMap::with_capacity(5);
    fields.insert(
        "content".to_owned(),
        JsonValue::Array(vec![JsonValue::Object(text_block)]),
    );
    fields.insert("structuredContent".to_owned(), structured);
    fields.insert("isError".to_owned(), JsonValue::Bool(false));
    build_complete_result(fields)
}

/// Tool schema definitions covering runtime, vault lifecycle, and folders.
fn vault_and_folder_tool_definitions() -> Vec<JsonValue> {
    vec![
        json!({
            "name": "get_config",
            "title": "Get configuration",
            "description": "Read the active scoped config.nom configuration across module and plugin sections.",
            "inputSchema": { "type": "object", "additionalProperties": false },
            "annotations": { "readOnlyHint": true, "destructiveHint": false, "idempotentHint": true, "openWorldHint": false }
        }),
        json!({
            "name": "get_runtime_status",
            "title": "Get runtime status",
            "description": "Return Stratomicon core runtime metadata, version, health, mode, and active vault path.",
            "inputSchema": { "type": "object", "additionalProperties": false },
            "annotations": { "readOnlyHint": true, "destructiveHint": false, "idempotentHint": true, "openWorldHint": false }
        }),
        json!({
            "name": "open_vault",
            "title": "Open vault",
            "description": "Open a local vault directory, optionally seeding Core plugin starter .nom files when empty.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "rawPath": { "type": ["string", "null"] },
                    "seedIfEmpty": { "type": "boolean" }
                }
            },
            "annotations": { "readOnlyHint": false, "destructiveHint": false, "idempotentHint": false, "openWorldHint": false }
        }),
        json!({
            "name": "list_folders",
            "title": "List folders",
            "description": "List all non-hidden relative folder paths in the open vault.",
            "inputSchema": { "type": "object", "additionalProperties": false },
            "annotations": { "readOnlyHint": true, "destructiveHint": false, "idempotentHint": true, "openWorldHint": false }
        }),
        json!({
            "name": "create_folder",
            "title": "Create folder",
            "description": "Create a safe relative folder path inside the open vault.",
            "inputSchema": {
                "type": "object",
                "required": ["relativePath"],
                "properties": {
                    "relativePath": { "type": "string" }
                }
            },
            "annotations": { "readOnlyHint": false, "destructiveHint": false, "idempotentHint": false, "openWorldHint": false }
        }),
        json!({
            "name": "rename_folder",
            "title": "Rename folder",
            "description": "Rename an existing folder in place inside the open vault, updating nested .nom index paths while preserving stable entity IDs and rejecting collisions with existing folders or files.",
            "inputSchema": {
                "type": "object",
                "required": ["oldRelativePath", "newName"],
                "properties": {
                    "newName": { "type": "string" },
                    "oldRelativePath": { "type": "string" }
                }
            },
            "annotations": { "readOnlyHint": false, "destructiveHint": false, "idempotentHint": false, "openWorldHint": false }
        }),
    ]
}

/// Tool schema definitions covering vault file listing, moving, opening, and raw text saves.
fn vault_file_tool_definitions() -> Vec<JsonValue> {
    vec![
        json!({
            "name": "list_vault_files",
            "title": "List vault files",
            "description": "List all non-hidden regular files (.nom and non-.nom) in the open vault.",
            "inputSchema": { "type": "object", "additionalProperties": false },
            "annotations": { "readOnlyHint": true, "destructiveHint": false, "idempotentHint": true, "openWorldHint": false }
        }),
        json!({
            "name": "move_vault_file",
            "title": "Move vault file",
            "description": "Move or rename any vault file (.nom or non-.nom) safely inside the open vault while preserving .nom entity IDs and live interlinks.",
            "inputSchema": {
                "type": "object",
                "required": ["oldRelativePath", "newRelativePath"],
                "properties": {
                    "newRelativePath": { "type": "string" },
                    "oldRelativePath": { "type": "string" }
                }
            },
            "annotations": { "readOnlyHint": false, "destructiveHint": false, "idempotentHint": false, "openWorldHint": false }
        }),
        json!({
            "name": "open_vault_file",
            "title": "Open vault file",
            "description": "Classify and open any vault file across the four-stage dispatch chain (.nom, plugin, raw UTF-8 text, or binary fallback).",
            "inputSchema": {
                "type": "object",
                "required": ["relativePath"],
                "properties": {
                    "mimeType": { "type": ["string", "null"] },
                    "relativePath": { "type": "string" }
                }
            },
            "annotations": { "readOnlyHint": true, "destructiveHint": false, "idempotentHint": true, "openWorldHint": false }
        }),
        json!({
            "name": "save_raw_text_file",
            "title": "Save raw text file",
            "description": "Save a non-.nom UTF-8 plain-text file atomically inside the open vault.",
            "inputSchema": {
                "type": "object",
                "required": ["relativePath", "content"],
                "properties": {
                    "content": { "type": "string" },
                    "relativePath": { "type": "string" }
                }
            },
            "annotations": { "readOnlyHint": false, "destructiveHint": false, "idempotentHint": true, "openWorldHint": false }
        }),
    ]
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tool_catalog_is_sorted_has_22_entries_and_declares_strict_zero_param_schemas() {
        let definitions = list_tool_definitions();
        assert_eq!(definitions.len(), 22);
        let names: Vec<&str> = definitions
            .iter()
            .filter_map(|tool| tool.get("name").and_then(JsonValue::as_str))
            .collect();
        let mut sorted = names.clone();
        sorted.sort_unstable();
        assert_eq!(names, sorted);

        let zero_param = [
            "get_active_schema",
            "get_config",
            "get_runtime_status",
            "list_folders",
            "list_plugins",
            "list_vault_files",
            "rebuild_index",
        ];
        for tool in definitions {
            let name = tool["name"].as_str().expect("tool name");
            assert!(
                tool["inputSchema"].get("$schema").is_none(),
                "inputSchema for `{name}` must omit $schema"
            );
            assert_eq!(
                tool["annotations"]["openWorldHint"],
                json!(false),
                "openWorldHint for `{name}` must be false"
            );
            if zero_param.contains(&name) {
                assert_eq!(
                    tool["inputSchema"],
                    json!({ "type": "object", "additionalProperties": false }),
                    "zero-parameter tool `{name}` schema mismatch"
                );
            }
        }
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
