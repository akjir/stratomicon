// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! MCP tool schema catalog and tool execution dispatch over [`ServerState`].
//!
//! Privileged user trust mutations (`set_global_wasm_enabled`, `set_plugin_wasm_approval`)
//! are intentionally excluded from the MCP tool surface so AI agents cannot self-approve
//! untrusted external WASM plugins.

use serde::de::DeserializeOwned;
use serde::Deserialize;
use serde_json::{json, Map as JsonMap, Value as JsonValue};

use crate::dto::{CreateDocumentRequestDto, DocumentFilterDto, NomDocumentDto};
use crate::error::ServerError;
use crate::mcp::JSONRPC_INVALID_PARAMS;
use crate::state::ServerState;

/// Executes one named MCP tool against [`ServerState`] and returns a `CallToolResult` JSON value.
///
/// Unknown tool names return `Err((JSONRPC_INVALID_PARAMS, ...))`. Domain failures for known tools
/// return `Ok(CallToolResult { isError: true, ... })` per MCP specification.
pub(crate) fn call_tool(
    state: &ServerState,
    tool_name: &str,
    arguments: JsonValue,
) -> Result<JsonValue, (i64, String)> {
    let mcp_state = state.as_mcp();
    let outcome = match tool_name {
        "create_document" => execute_create_document(&mcp_state, arguments),
        "create_folder" => execute_create_folder(&mcp_state, arguments),
        "delete_document" => execute_delete_document(&mcp_state, arguments),
        "get_config" => execute_get_config(&mcp_state),
        "get_document" => execute_get_document(&mcp_state, arguments),
        "get_runtime_status" => execute_get_runtime_status(&mcp_state),
        "get_sync_rules_for" => execute_get_sync_rules_for(&mcp_state, arguments),
        "invoke_plugin_command" => execute_invoke_plugin_command(&mcp_state, arguments),
        "list_documents" => execute_list_documents(&mcp_state, arguments),
        "list_folders" => execute_list_folders(&mcp_state),
        "list_plugins" => execute_list_plugins(&mcp_state),
        "list_vault_files" => execute_list_vault_files(&mcp_state),
        "move_document" => execute_move_document(&mcp_state, arguments),
        "move_vault_file" => execute_move_vault_file(&mcp_state, arguments),
        "open_vault" => execute_open_vault(&mcp_state, arguments),
        "open_vault_file" => execute_open_vault_file(&mcp_state, arguments),
        "rebuild_index" => execute_rebuild_index(&mcp_state),
        "rename_folder" => execute_rename_folder(&mcp_state, arguments),
        "save_document" => execute_save_document(&mcp_state, arguments),
        "save_raw_nom" => execute_save_raw_nom(&mcp_state, arguments),
        "save_raw_text_file" => execute_save_raw_text_file(&mcp_state, arguments),
        _ => {
            return Err((
                JSONRPC_INVALID_PARAMS,
                "Requested MCP tool was not found.".to_owned(),
            ))
        }
    };

    Ok(match outcome {
        Ok(structured) => tool_success(&structured),
        Err(error) => tool_error(&error),
    })
}

/// Returns the complete catalog of MCP tool definitions with JSON Schema `inputSchema` objects.
#[must_use]
pub(crate) fn list_tool_definitions() -> Vec<JsonValue> {
    let mut definitions = Vec::with_capacity(21);
    definitions.extend(document_read_tool_definitions());
    definitions.extend(document_write_tool_definitions());
    definitions.extend(vault_and_file_tool_definitions());
    definitions.extend(plugin_and_sync_tool_definitions());
    definitions
}

/// Arguments for `delete_document` and `get_document`.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct DocumentIdArgs {
    document_id: String,
}

/// Arguments for `invoke_plugin_command`.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct InvokePluginArgs {
    command: String,
    payload: Option<JsonValue>,
    plugin_id: String,
}

/// Arguments for `move_document`.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct MoveDocumentArgs {
    document_id: String,
    new_relative_path: String,
}

/// Arguments for `move_vault_file`.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct MoveVaultFileArgs {
    new_relative_path: String,
    old_relative_path: String,
}

/// Arguments for `open_vault`.
#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct OpenVaultArgs {
    raw_path: Option<String>,
    seed_if_empty: Option<bool>,
}

/// Arguments for `open_vault_file`.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct OpenVaultFileArgs {
    mime_type: Option<String>,
    relative_path: String,
}

/// Arguments for tools accepting a single `relativePath`.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RelativePathArgs {
    relative_path: String,
}

/// Arguments for `rename_folder`.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RenameFolderArgs {
    new_name: String,
    old_relative_path: String,
}

/// Arguments for `save_document`.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SaveDocumentArgs {
    document: NomDocumentDto,
}

/// Arguments for `save_raw_nom`.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SaveRawNomArgs {
    document_id: String,
    raw_source: String,
}

/// Arguments for `save_raw_text_file`.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SaveRawTextArgs {
    content: String,
    relative_path: String,
}

/// Deserializes tool arguments into `T`, returning a sanitized [`ServerError`] on schema mismatch.
fn decode_tool_args<T: DeserializeOwned>(arguments: JsonValue) -> Result<T, ServerError> {
    serde_json::from_value(arguments).map_err(|_| ServerError::BadRequest {
        code: "invalid_tool_arguments",
        message: "Tool arguments do not match the declared input schema.",
    })
}

/// Tool schema definitions covering `.nom` document listing, retrieval, and index rebuild.
fn document_read_tool_definitions() -> Vec<JsonValue> {
    vec![
        json!({
            "name": "list_documents",
            "description": "Search and filter indexed .nom documents by query text, kind, tag, template ID, or property.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "kind": { "type": "string", "enum": ["note", "template"] },
                    "limit": { "type": "integer", "minimum": 1, "maximum": 200 },
                    "propertyKey": { "type": "string" },
                    "propertyValue": { "type": "string" },
                    "searchQuery": { "type": "string" },
                    "tag": { "type": "string" },
                    "templateId": { "type": "string" }
                }
            }
        }),
        json!({
            "name": "get_document",
            "description": "Fetch a .nom document by stable path-independent ID including structured blocks, canonical raw .nom source, outgoing interlinks, backlinks, and live SQLite query results.",
            "inputSchema": {
                "type": "object",
                "required": ["documentId"],
                "properties": {
                    "documentId": { "type": "string" }
                }
            }
        }),
        json!({
            "name": "rebuild_index",
            "description": "Delete and rebuild the disposable SQLite index from canonical .nom files on disk.",
            "inputSchema": { "type": "object", "properties": {} }
        }),
    ]
}

/// Tool schema definitions covering `.nom` document creation, saving, moving, and deletion.
fn document_write_tool_definitions() -> Vec<JsonValue> {
    vec![
        json!({
            "name": "create_document",
            "description": "Create a new .nom note or template document in the open vault. The .nom filename stem is the document title.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "kind": { "type": "string", "enum": ["note", "template"] },
                    "relativePath": {
                        "type": "string",
                        "description": "Optional explicit relative .nom path whose filename stem becomes the document title."
                    },
                    "templateId": { "type": "string" },
                    "title": {
                        "type": "string",
                        "description": "Desired filename stem when relativePath is omitted (defaults to Untitled)."
                    }
                }
            }
        }),
        json!({
            "name": "save_document",
            "description": "Validate, serialize, and persist a structured .nom document object to disk and update the SQLite index. Use move_document to rename a document.",
            "inputSchema": {
                "type": "object",
                "required": ["document"],
                "properties": {
                    "document": {
                        "type": "object",
                        "required": ["id", "kind", "blocks"],
                        "properties": {
                            "blocks": {
                                "type": "array",
                                "description": "Ordered building blocks (text, heading, properties, checklist, callout, query, or custom)."
                            },
                            "id": { "type": "string" },
                            "kind": { "type": "string", "enum": ["note", "template"] },
                            "tags": { "type": "array", "items": { "type": "string" } },
                            "templateId": { "type": ["string", "null"] }
                        }
                    }
                }
            }
        }),
        json!({
            "name": "save_raw_nom",
            "description": "Parse and save raw .nom plain text directly while enforcing matching document ID.",
            "inputSchema": {
                "type": "object",
                "required": ["documentId", "rawSource"],
                "properties": {
                    "documentId": { "type": "string" },
                    "rawSource": { "type": "string" }
                }
            }
        }),
        json!({
            "name": "move_document",
            "description": "Move or rename a .nom file on disk, updating its filename-derived title and live interlink display references while preserving its stable document ID.",
            "inputSchema": {
                "type": "object",
                "required": ["documentId", "newRelativePath"],
                "properties": {
                    "documentId": { "type": "string" },
                    "newRelativePath": { "type": "string" }
                }
            }
        }),
        json!({
            "name": "delete_document",
            "description": "Delete a .nom document from disk and remove it from the disposable SQLite index.",
            "inputSchema": {
                "type": "object",
                "required": ["documentId"],
                "properties": {
                    "documentId": { "type": "string" }
                }
            }
        }),
    ]
}

/// Executes `create_document`.
fn execute_create_document(
    state: &ServerState,
    arguments: JsonValue,
) -> Result<JsonValue, ServerError> {
    let request: CreateDocumentRequestDto = decode_tool_args(arguments)?;
    let detail = state.create_document(request)?;
    to_json_value(detail)
}

/// Executes `create_folder`.
fn execute_create_folder(
    state: &ServerState,
    arguments: JsonValue,
) -> Result<JsonValue, ServerError> {
    let args: RelativePathArgs = decode_tool_args(arguments)?;
    let folders = state.create_folder(&args.relative_path)?;
    Ok(json!({ "folders": folders }))
}

/// Executes `delete_document`.
fn execute_delete_document(
    state: &ServerState,
    arguments: JsonValue,
) -> Result<JsonValue, ServerError> {
    let args: DocumentIdArgs = decode_tool_args(arguments)?;
    let index_stats = state.delete_document(&args.document_id)?;
    to_json_value(index_stats)
}

/// Executes `get_config`.
fn execute_get_config(state: &ServerState) -> Result<JsonValue, ServerError> {
    to_json_value(state.get_config()?)
}

/// Executes `get_document`.
fn execute_get_document(
    state: &ServerState,
    arguments: JsonValue,
) -> Result<JsonValue, ServerError> {
    let args: DocumentIdArgs = decode_tool_args(arguments)?;
    let detail = state.get_document(&args.document_id)?;
    to_json_value(detail)
}

/// Executes `get_runtime_status`.
fn execute_get_runtime_status(state: &ServerState) -> Result<JsonValue, ServerError> {
    to_json_value(state.get_runtime_status()?)
}

/// Executes `get_sync_rules_for`.
fn execute_get_sync_rules_for(
    state: &ServerState,
    arguments: JsonValue,
) -> Result<JsonValue, ServerError> {
    let args: RelativePathArgs = decode_tool_args(arguments)?;
    to_json_value(state.get_sync_rules_for(&args.relative_path)?)
}

/// Executes `invoke_plugin_command`.
fn execute_invoke_plugin_command(
    state: &ServerState,
    arguments: JsonValue,
) -> Result<JsonValue, ServerError> {
    let args: InvokePluginArgs = decode_tool_args(arguments)?;
    let payload = args
        .payload
        .unwrap_or_else(|| JsonValue::Object(JsonMap::new()));
    state.invoke_plugin_command(&args.plugin_id, &args.command, &payload)
}

/// Executes `list_documents`.
fn execute_list_documents(
    state: &ServerState,
    arguments: JsonValue,
) -> Result<JsonValue, ServerError> {
    let filter: DocumentFilterDto = decode_tool_args(arguments)?;
    let documents = state.list_documents(filter)?;
    Ok(json!({ "documents": to_json_value(documents)? }))
}

/// Executes `list_folders`.
fn execute_list_folders(state: &ServerState) -> Result<JsonValue, ServerError> {
    let folders = state.list_folders()?;
    Ok(json!({ "folders": folders }))
}

/// Executes `list_plugins`.
fn execute_list_plugins(state: &ServerState) -> Result<JsonValue, ServerError> {
    let plugins = state.list_plugins()?;
    Ok(json!({ "plugins": to_json_value(plugins)? }))
}

/// Executes `list_vault_files`.
fn execute_list_vault_files(state: &ServerState) -> Result<JsonValue, ServerError> {
    let files = state.list_vault_files()?;
    Ok(json!({ "files": to_json_value(files)? }))
}

/// Executes `move_document`.
fn execute_move_document(
    state: &ServerState,
    arguments: JsonValue,
) -> Result<JsonValue, ServerError> {
    let args: MoveDocumentArgs = decode_tool_args(arguments)?;
    let detail = state.move_document(&args.document_id, &args.new_relative_path)?;
    to_json_value(detail)
}

/// Executes `move_vault_file`.
fn execute_move_vault_file(
    state: &ServerState,
    arguments: JsonValue,
) -> Result<JsonValue, ServerError> {
    let args: MoveVaultFileArgs = decode_tool_args(arguments)?;
    let moved = state.move_vault_file(&args.old_relative_path, &args.new_relative_path)?;
    to_json_value(moved)
}

/// Executes `open_vault`.
fn execute_open_vault(state: &ServerState, arguments: JsonValue) -> Result<JsonValue, ServerError> {
    let args: OpenVaultArgs = decode_tool_args(arguments)?;
    let snapshot =
        state.open_vault(args.raw_path.as_deref(), args.seed_if_empty.unwrap_or(true))?;
    to_json_value(snapshot)
}

/// Executes `open_vault_file`.
fn execute_open_vault_file(
    state: &ServerState,
    arguments: JsonValue,
) -> Result<JsonValue, ServerError> {
    let args: OpenVaultFileArgs = decode_tool_args(arguments)?;
    let opened = state.open_vault_file(&args.relative_path, args.mime_type.as_deref())?;
    to_json_value(opened)
}

/// Executes `rebuild_index`.
fn execute_rebuild_index(state: &ServerState) -> Result<JsonValue, ServerError> {
    to_json_value(state.rebuild_index()?)
}

/// Executes `rename_folder`.
fn execute_rename_folder(
    state: &ServerState,
    arguments: JsonValue,
) -> Result<JsonValue, ServerError> {
    let args: RenameFolderArgs = decode_tool_args(arguments)?;
    let renamed = state.rename_folder(&args.old_relative_path, &args.new_name)?;
    to_json_value(renamed)
}

/// Executes `save_document`.
fn execute_save_document(
    state: &ServerState,
    arguments: JsonValue,
) -> Result<JsonValue, ServerError> {
    let args: SaveDocumentArgs = decode_tool_args(arguments)?;
    let detail = state.save_document(args.document)?;
    to_json_value(detail)
}

/// Executes `save_raw_nom`.
fn execute_save_raw_nom(
    state: &ServerState,
    arguments: JsonValue,
) -> Result<JsonValue, ServerError> {
    let args: SaveRawNomArgs = decode_tool_args(arguments)?;
    let detail = state.save_raw_nom(&args.document_id, &args.raw_source)?;
    to_json_value(detail)
}

/// Executes `save_raw_text_file`.
fn execute_save_raw_text_file(
    state: &ServerState,
    arguments: JsonValue,
) -> Result<JsonValue, ServerError> {
    let args: SaveRawTextArgs = decode_tool_args(arguments)?;
    let saved = state.save_raw_text_file(&args.relative_path, &args.content)?;
    to_json_value(saved)
}

/// Tool schema definitions covering plugin inspection, plugin commands, and sync rules.
fn plugin_and_sync_tool_definitions() -> Vec<JsonValue> {
    vec![
        json!({
            "name": "list_plugins",
            "description": "List all loaded core and external plugins with origin, risk classification, permissions, and declared commands.",
            "inputSchema": { "type": "object", "properties": {} }
        }),
        json!({
            "name": "invoke_plugin_command",
            "description": "Execute a declared sandboxed WASM plugin command under active trust policy and sandbox limits.",
            "inputSchema": {
                "type": "object",
                "required": ["pluginId", "command"],
                "properties": {
                    "command": { "type": "string" },
                    "payload": { "type": "object" },
                    "pluginId": { "type": "string" }
                }
            }
        }),
        json!({
            "name": "get_sync_rules_for",
            "description": "Resolve effective declarative sync rules for a vault-relative file path.",
            "inputSchema": {
                "type": "object",
                "required": ["relativePath"],
                "properties": {
                    "relativePath": { "type": "string" }
                }
            }
        }),
    ]
}

/// Serializes any DTO into a `serde_json::Value`.
fn to_json_value<T: serde::Serialize>(value: T) -> Result<JsonValue, ServerError> {
    serde_json::to_value(value).map_err(|_| ServerError::StateUnavailable)
}

/// Wraps a sanitized [`ServerError`] into an MCP `CallToolResult` with `isError: true`.
fn tool_error(error: &ServerError) -> JsonValue {
    let message = error.sanitized_message();
    json!({
        "content": [{ "type": "text", "text": message }],
        "structuredContent": {
            "code": error.code(),
            "message": message,
        },
        "isError": true
    })
}

/// Wraps a structured JSON payload into an MCP `CallToolResult` with `isError: false`.
fn tool_success(structured: &JsonValue) -> JsonValue {
    let serialized = serde_json::to_string(structured).unwrap_or_else(|_| "{}".to_owned());
    json!({
        "content": [{ "type": "text", "text": serialized }],
        "structuredContent": structured,
        "isError": false
    })
}

/// Tool schema definitions covering runtime, vault lifecycle, folders, and vault files.
fn vault_and_file_tool_definitions() -> Vec<JsonValue> {
    vec![
        json!({
            "name": "get_config",
            "description": "Read the active scoped config.nom configuration across module and plugin sections.",
            "inputSchema": { "type": "object", "properties": {} }
        }),
        json!({
            "name": "get_runtime_status",
            "description": "Return Stratomicon core runtime metadata, version, health, mode, and active vault path.",
            "inputSchema": { "type": "object", "properties": {} }
        }),
        json!({
            "name": "open_vault",
            "description": "Open a local vault directory, optionally seeding starter .nom documents when empty.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "rawPath": { "type": ["string", "null"] },
                    "seedIfEmpty": { "type": "boolean" }
                }
            }
        }),
        json!({
            "name": "list_folders",
            "description": "List all non-hidden relative folder paths in the open vault.",
            "inputSchema": { "type": "object", "properties": {} }
        }),
        json!({
            "name": "create_folder",
            "description": "Create a safe relative folder path inside the open vault.",
            "inputSchema": {
                "type": "object",
                "required": ["relativePath"],
                "properties": {
                    "relativePath": { "type": "string" }
                }
            }
        }),
        json!({
            "name": "rename_folder",
            "description": "Rename an existing folder in place inside the open vault, updating nested .nom index paths while preserving stable document IDs and rejecting collisions with existing folders or files.",
            "inputSchema": {
                "type": "object",
                "required": ["oldRelativePath", "newName"],
                "properties": {
                    "newName": { "type": "string" },
                    "oldRelativePath": { "type": "string" }
                }
            }
        }),
        json!({
            "name": "list_vault_files",
            "description": "List all non-hidden regular files (.nom and non-.nom) in the open vault.",
            "inputSchema": { "type": "object", "properties": {} }
        }),
        json!({
            "name": "move_vault_file",
            "description": "Move or rename any vault file (.nom or non-.nom) safely inside the open vault while preserving .nom document IDs and live interlinks.",
            "inputSchema": {
                "type": "object",
                "required": ["oldRelativePath", "newRelativePath"],
                "properties": {
                    "newRelativePath": { "type": "string" },
                    "oldRelativePath": { "type": "string" }
                }
            }
        }),
        json!({
            "name": "open_vault_file",
            "description": "Classify and open any vault file across the four-stage dispatch chain (.nom, plugin, raw UTF-8 text, or binary fallback).",
            "inputSchema": {
                "type": "object",
                "required": ["relativePath"],
                "properties": {
                    "mimeType": { "type": ["string", "null"] },
                    "relativePath": { "type": "string" }
                }
            }
        }),
        json!({
            "name": "save_raw_text_file",
            "description": "Save a non-.nom UTF-8 plain-text file atomically inside the open vault.",
            "inputSchema": {
                "type": "object",
                "required": ["relativePath", "content"],
                "properties": {
                    "content": { "type": "string" },
                    "relativePath": { "type": "string" }
                }
            }
        }),
    ]
}
