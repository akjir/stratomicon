// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Model Context Protocol (MCP) JSON-RPC 2.0 dispatcher over [`ServerState`].

mod resources;
mod tools;

use serde_json::{json, Map as JsonMap, Value as JsonValue};

use crate::error::{
    JSONRPC_INVALID_PARAMS, JSONRPC_INVALID_REQUEST, JSONRPC_METHOD_NOT_FOUND, JSONRPC_PARSE_ERROR,
};
use crate::mcp::resources::{
    get_prompt, list_prompts, list_resource_templates, list_resources, read_resource,
};
use crate::mcp::tools::{call_tool, list_tool_definitions};
use crate::state::ServerState;

/// Maximum number of JSON-RPC requests allowed in a single MCP batch payload.
pub const MAX_MCP_BATCH_SIZE: usize = 32;

/// Maximum permitted raw byte length of one MCP JSON-RPC message (4 MiB).
pub const MAX_MCP_MESSAGE_BYTES: usize = 4 * 1024 * 1024;

/// Primary MCP protocol version advertised by `stratomicon-server`.
pub const MCP_PROTOCOL_VERSION: &str = "2025-03-26";

/// JSON-RPC 2.0 protocol version string.
const JSONRPC_VERSION: &str = "2.0";

/// Ordered list of supported MCP protocol versions negotiated during `initialize`.
const SUPPORTED_PROTOCOL_VERSIONS: [&str; 2] = [MCP_PROTOCOL_VERSION, "2024-11-05"];

/// Result of dispatching a raw or parsed JSON-RPC 2.0 MCP message.
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum McpOutcome {
    /// Input contained only notifications or responses requiring no JSON-RPC reply.
    NoResponse,
    /// Input produced a JSON-RPC 2.0 response object or batch response array.
    Response {
        /// True when the reply includes a successful `initialize` response.
        initialize_succeeded: bool,
        /// Serialized JSON-RPC response value.
        payload: JsonValue,
    },
}

/// Parses and dispatches a raw UTF-8 JSON-RPC 2.0 MCP payload.
#[must_use]
pub fn handle_mcp_raw_message(state: &ServerState, raw_message: &[u8]) -> McpOutcome {
    if raw_message.len() > MAX_MCP_MESSAGE_BYTES {
        return McpOutcome::Response {
            initialize_succeeded: false,
            payload: jsonrpc_error(
                JsonValue::Null,
                JSONRPC_INVALID_REQUEST,
                "MCP message exceeds maximum permitted byte size.",
            ),
        };
    }

    let parsed: JsonValue = match serde_json::from_slice(raw_message) {
        Ok(value) => value,
        Err(_) => {
            return McpOutcome::Response {
                initialize_succeeded: false,
                payload: jsonrpc_error(
                    JsonValue::Null,
                    JSONRPC_PARSE_ERROR,
                    "Message body is not valid JSON.",
                ),
            };
        }
    };

    handle_mcp_value(state, parsed)
}

/// Dispatches an already-parsed JSON-RPC 2.0 MCP value (single message or bounded batch).
#[must_use]
pub fn handle_mcp_value(state: &ServerState, value: JsonValue) -> McpOutcome {
    match value {
        JsonValue::Object(object) => handle_single_object(state, object),
        JsonValue::Array(items) => handle_batch(state, items),
        _ => McpOutcome::Response {
            initialize_succeeded: false,
            payload: jsonrpc_error(
                JsonValue::Null,
                JSONRPC_INVALID_REQUEST,
                "JSON-RPC payload must be an object or non-empty array.",
            ),
        },
    }
}

/// Constructs a JSON-RPC 2.0 error response payload taking ownership of `id`.
#[must_use]
pub(crate) fn jsonrpc_error(id: JsonValue, code: i64, message: &str) -> JsonValue {
    let mut error_body = JsonMap::with_capacity(2);
    error_body.insert("code".to_owned(), JsonValue::from(code));
    error_body.insert("message".to_owned(), JsonValue::String(message.to_owned()));

    let mut envelope = JsonMap::with_capacity(3);
    envelope.insert(
        "jsonrpc".to_owned(),
        JsonValue::String(JSONRPC_VERSION.to_owned()),
    );
    envelope.insert("id".to_owned(), id);
    envelope.insert("error".to_owned(), JsonValue::Object(error_body));
    JsonValue::Object(envelope)
}

/// Constructs a JSON-RPC 2.0 success response payload moving `id` and `result` without cloning.
#[must_use]
pub(crate) fn jsonrpc_result(id: JsonValue, result: JsonValue) -> JsonValue {
    let mut envelope = JsonMap::with_capacity(3);
    envelope.insert(
        "jsonrpc".to_owned(),
        JsonValue::String(JSONRPC_VERSION.to_owned()),
    );
    envelope.insert("id".to_owned(), id);
    envelope.insert("result".to_owned(), result);
    JsonValue::Object(envelope)
}

/// Wraps a single key/value entry into a JSON object without extra Serde traversal.
fn build_singleton_object(key: &str, value: JsonValue) -> JsonValue {
    let mut object = JsonMap::with_capacity(1);
    object.insert(key.to_owned(), value);
    JsonValue::Object(object)
}

/// Dispatches one JSON-RPC request method and returns its JSON-RPC result or error payload.
fn dispatch_method(
    state: &ServerState,
    id: JsonValue,
    method: &str,
    parameters: JsonValue,
) -> (bool, JsonValue) {
    match method {
        "initialize" => (true, jsonrpc_result(id, handle_initialize(&parameters))),
        "ping" => (false, jsonrpc_result(id, JsonValue::Object(JsonMap::new()))),
        "tools/list" => (
            false,
            jsonrpc_result(
                id,
                build_singleton_object("tools", JsonValue::Array(list_tool_definitions().to_vec())),
            ),
        ),
        "tools/call" => (false, handle_tools_call(state, id, parameters)),
        "resources/list" => (
            false,
            jsonrpc_result(
                id,
                build_singleton_object("resources", JsonValue::Array(list_resources(state))),
            ),
        ),
        "resources/templates/list" => (
            false,
            jsonrpc_result(
                id,
                build_singleton_object(
                    "resourceTemplates",
                    JsonValue::Array(list_resource_templates().to_vec()),
                ),
            ),
        ),
        "resources/read" => (false, handle_resources_read(state, id, &parameters)),
        "prompts/list" => (
            false,
            jsonrpc_result(
                id,
                build_singleton_object("prompts", JsonValue::Array(list_prompts().to_vec())),
            ),
        ),
        "prompts/get" => (false, handle_prompts_get(state, id, &parameters)),
        _ => (
            false,
            jsonrpc_error(
                id,
                JSONRPC_METHOD_NOT_FOUND,
                "Requested MCP method was not found.",
            ),
        ),
    }
}

/// Processes a bounded JSON-RPC 2.0 batch array.
fn handle_batch(state: &ServerState, items: Vec<JsonValue>) -> McpOutcome {
    if items.is_empty() || items.len() > MAX_MCP_BATCH_SIZE {
        return McpOutcome::Response {
            initialize_succeeded: false,
            payload: jsonrpc_error(
                JsonValue::Null,
                JSONRPC_INVALID_REQUEST,
                "JSON-RPC batch must contain between 1 and 32 items.",
            ),
        };
    }

    let mut responses = Vec::with_capacity(items.len());
    let mut initialize_succeeded = false;
    for item in items {
        let item_outcome = match item {
            JsonValue::Object(object) => handle_single_object(state, object),
            _ => McpOutcome::Response {
                initialize_succeeded: false,
                payload: jsonrpc_error(
                    JsonValue::Null,
                    JSONRPC_INVALID_REQUEST,
                    "Each batch entry must be a JSON-RPC object.",
                ),
            },
        };
        if let McpOutcome::Response {
            initialize_succeeded: item_initialized,
            payload,
        } = item_outcome
        {
            initialize_succeeded |= item_initialized;
            responses.push(payload);
        }
    }

    if responses.is_empty() {
        McpOutcome::NoResponse
    } else {
        McpOutcome::Response {
            initialize_succeeded,
            payload: JsonValue::Array(responses),
        }
    }
}

/// Builds the MCP `initialize` handshake response negotiating protocol version and capabilities.
fn handle_initialize(parameters: &JsonValue) -> JsonValue {
    let requested = parameters
        .as_object()
        .and_then(|object| object.get("protocolVersion"))
        .and_then(JsonValue::as_str);
    let negotiated = requested
        .filter(|version| SUPPORTED_PROTOCOL_VERSIONS.contains(version))
        .unwrap_or(MCP_PROTOCOL_VERSION);

    json!({
        "protocolVersion": negotiated,
        "capabilities": {
            "prompts": { "listChanged": false },
            "resources": { "listChanged": false, "subscribe": false },
            "tools": { "listChanged": false }
        },
        "serverInfo": {
            "name": "stratomicon-server",
            "version": env!("CARGO_PKG_VERSION")
        },
        "instructions": "Stratomicon local-first knowledge vault server backed by CoreApi. Use tools to open vaults, search or edit .nom documents, manage folders and files, and invoke declared plugin commands."
    })
}

/// Handles `prompts/get` parameter extraction and resolution.
fn handle_prompts_get(state: &ServerState, id: JsonValue, parameters: &JsonValue) -> JsonValue {
    let Some(object) = parameters.as_object() else {
        return jsonrpc_error(
            id,
            JSONRPC_INVALID_PARAMS,
            "Prompt parameters must be an object.",
        );
    };
    let Some(name) = object.get("name").and_then(JsonValue::as_str) else {
        return jsonrpc_error(id, JSONRPC_INVALID_PARAMS, "Prompt name is required.");
    };
    let arguments = object.get("arguments");
    match get_prompt(state, name, arguments) {
        Ok(result) => jsonrpc_result(id, result),
        Err(error) => jsonrpc_error(id, error.code, &error.message),
    }
}

/// Handles `resources/read` parameter validation and resource retrieval.
fn handle_resources_read(state: &ServerState, id: JsonValue, parameters: &JsonValue) -> JsonValue {
    let Some(uri) = parameters
        .as_object()
        .and_then(|object| object.get("uri"))
        .and_then(JsonValue::as_str)
    else {
        return jsonrpc_error(id, JSONRPC_INVALID_PARAMS, "Resource URI is required.");
    };
    match read_resource(state, uri) {
        Ok(contents) => jsonrpc_result(
            id,
            build_singleton_object("contents", JsonValue::Array(contents)),
        ),
        Err(error) => jsonrpc_error(id, error.code, &error.message),
    }
}

/// Handles a single owned JSON-RPC 2.0 request or notification object without DOM cloning.
fn handle_single_object(state: &ServerState, mut object: JsonMap<String, JsonValue>) -> McpOutcome {
    let id_entry = object.remove("id");
    let has_id = id_entry.is_some();
    let id = id_entry.unwrap_or(JsonValue::Null);

    let version_valid = object
        .get("jsonrpc")
        .and_then(JsonValue::as_str)
        .is_some_and(|version| version == JSONRPC_VERSION);
    if !version_valid {
        return McpOutcome::Response {
            initialize_succeeded: false,
            payload: jsonrpc_error(
                id,
                JSONRPC_INVALID_REQUEST,
                "Field jsonrpc must be \"2.0\".",
            ),
        };
    }

    let Some(JsonValue::String(method)) = object.remove("method") else {
        if has_id && (object.contains_key("result") || object.contains_key("error")) {
            return McpOutcome::NoResponse;
        }
        return McpOutcome::Response {
            initialize_succeeded: false,
            payload: jsonrpc_error(
                id,
                JSONRPC_INVALID_REQUEST,
                "Field method must be a string.",
            ),
        };
    };

    if !has_id {
        return McpOutcome::NoResponse;
    }

    if !is_valid_jsonrpc_id(&id) {
        return McpOutcome::Response {
            initialize_succeeded: false,
            payload: jsonrpc_error(
                JsonValue::Null,
                JSONRPC_INVALID_REQUEST,
                "Field id must be a string, number, or null.",
            ),
        };
    }

    let parameters = object.remove("params").unwrap_or(JsonValue::Null);
    let (initialize_succeeded, payload) = dispatch_method(state, id, &method, parameters);
    McpOutcome::Response {
        initialize_succeeded,
        payload,
    }
}

/// Handles `tools/call` parameter validation and delegation to [`call_tool`] without cloning arguments.
fn handle_tools_call(state: &ServerState, id: JsonValue, parameters: JsonValue) -> JsonValue {
    let JsonValue::Object(mut parameter_object) = parameters else {
        return jsonrpc_error(
            id,
            JSONRPC_INVALID_PARAMS,
            "Tool call parameters must be an object.",
        );
    };
    let Some(JsonValue::String(tool_name)) = parameter_object.remove("name") else {
        return jsonrpc_error(id, JSONRPC_INVALID_PARAMS, "Tool name is required.");
    };
    let arguments = match parameter_object.remove("arguments") {
        None | Some(JsonValue::Null) => JsonValue::Object(JsonMap::new()),
        Some(value @ JsonValue::Object(_)) => value,
        Some(_) => {
            return jsonrpc_error(
                id,
                JSONRPC_INVALID_PARAMS,
                "Tool arguments must be a JSON object.",
            );
        }
    };

    match call_tool(state, &tool_name, arguments) {
        Ok(result) => jsonrpc_result(id, result),
        Err(error) => jsonrpc_error(id, error.code, &error.message),
    }
}

/// Returns true when a JSON-RPC `id` is a string, integer/number, or null.
const fn is_valid_jsonrpc_id(id: &JsonValue) -> bool {
    matches!(
        id,
        JsonValue::Null | JsonValue::Number(_) | JsonValue::String(_)
    )
}
