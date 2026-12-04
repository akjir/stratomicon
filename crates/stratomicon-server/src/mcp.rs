// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Model Context Protocol (MCP) JSON-RPC 2.0 dispatcher over [`ServerState`].

use serde_json::{json, Map as JsonMap, Value as JsonValue};

use crate::mcp_resources::{
    get_prompt, list_prompts, list_resource_templates, list_resources, read_resource,
};
use crate::mcp_tools::{call_tool, list_tool_definitions};
use crate::state::ServerState;

/// JSON-RPC 2.0 protocol version string.
const JSONRPC_VERSION: &str = "2.0";

/// JSON-RPC 2.0 error code for internal server errors.
pub const JSONRPC_INTERNAL_ERROR: i64 = -32603;

/// JSON-RPC 2.0 error code for invalid method parameters.
pub const JSONRPC_INVALID_PARAMS: i64 = -32602;

/// JSON-RPC 2.0 error code for malformed JSON-RPC request objects.
pub const JSONRPC_INVALID_REQUEST: i64 = -32600;

/// JSON-RPC 2.0 error code for unrecognized method names.
pub const JSONRPC_METHOD_NOT_FOUND: i64 = -32601;

/// JSON-RPC 2.0 error code for invalid JSON payloads.
pub const JSONRPC_PARSE_ERROR: i64 = -32700;

/// MCP application-defined error code for missing resource URIs.
pub const MCP_RESOURCE_NOT_FOUND: i64 = -32002;

/// Maximum number of JSON-RPC requests allowed in a single MCP batch payload.
pub const MAX_MCP_BATCH_SIZE: usize = 32;

/// Maximum permitted raw byte length of one MCP JSON-RPC message (4 MiB).
pub const MAX_MCP_MESSAGE_BYTES: usize = 4 * 1024 * 1024;

/// Primary MCP protocol version advertised by `stratomicon-server`.
pub const MCP_PROTOCOL_VERSION: &str = "2025-03-26";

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
                &JsonValue::Null,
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
                    &JsonValue::Null,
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
        JsonValue::Object(object) => handle_single_object(state, &object),
        JsonValue::Array(items) => handle_batch(state, items),
        _ => McpOutcome::Response {
            initialize_succeeded: false,
            payload: jsonrpc_error(
                &JsonValue::Null,
                JSONRPC_INVALID_REQUEST,
                "JSON-RPC payload must be an object or non-empty array.",
            ),
        },
    }
}

/// Constructs a JSON-RPC 2.0 error response payload.
#[must_use]
pub(crate) fn jsonrpc_error(id: &JsonValue, code: i64, message: &str) -> JsonValue {
    json!({
        "jsonrpc": JSONRPC_VERSION,
        "id": id,
        "error": {
            "code": code,
            "message": message,
        }
    })
}

/// Constructs a JSON-RPC 2.0 success response payload.
#[must_use]
pub(crate) fn jsonrpc_result(id: &JsonValue, result: &JsonValue) -> JsonValue {
    json!({
        "jsonrpc": JSONRPC_VERSION,
        "id": id,
        "result": result,
    })
}

/// Dispatches one JSON-RPC request method and returns its JSON-RPC result or error payload.
fn dispatch_method(
    state: &ServerState,
    id: &JsonValue,
    method: &str,
    params: &JsonValue,
) -> (bool, JsonValue) {
    match method {
        "initialize" => (true, jsonrpc_result(id, &handle_initialize(params))),
        "ping" => (false, jsonrpc_result(id, &json!({}))),
        "tools/list" => (
            false,
            jsonrpc_result(id, &json!({ "tools": list_tool_definitions() })),
        ),
        "tools/call" => (false, handle_tools_call(state, id, params)),
        "resources/list" => (
            false,
            jsonrpc_result(id, &json!({ "resources": list_resources(state) })),
        ),
        "resources/templates/list" => (
            false,
            jsonrpc_result(
                id,
                &json!({ "resourceTemplates": list_resource_templates() }),
            ),
        ),
        "resources/read" => (false, handle_resources_read(state, id, params)),
        "prompts/list" => (
            false,
            jsonrpc_result(id, &json!({ "prompts": list_prompts() })),
        ),
        "prompts/get" => (false, handle_prompts_get(state, id, params)),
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
                &JsonValue::Null,
                JSONRPC_INVALID_REQUEST,
                "JSON-RPC batch must contain between 1 and 32 items.",
            ),
        };
    }

    let mut responses = Vec::with_capacity(items.len());
    let mut initialize_succeeded = false;
    for item in items {
        let item_outcome = match item {
            JsonValue::Object(object) => handle_single_object(state, &object),
            _ => McpOutcome::Response {
                initialize_succeeded: false,
                payload: jsonrpc_error(
                    &JsonValue::Null,
                    JSONRPC_INVALID_REQUEST,
                    "Each batch entry must be a JSON-RPC object.",
                ),
            },
        };
        if let McpOutcome::Response {
            initialize_succeeded: did_init,
            payload,
        } = item_outcome
        {
            initialize_succeeded |= did_init;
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
fn handle_initialize(params: &JsonValue) -> JsonValue {
    let requested = params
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
fn handle_prompts_get(state: &ServerState, id: &JsonValue, params: &JsonValue) -> JsonValue {
    let Some(object) = params.as_object() else {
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
        Ok(result) => jsonrpc_result(id, &result),
        Err((code, message)) => jsonrpc_error(id, code, &message),
    }
}

/// Handles `resources/read` parameter validation and resource retrieval.
fn handle_resources_read(state: &ServerState, id: &JsonValue, params: &JsonValue) -> JsonValue {
    let Some(uri) = params
        .as_object()
        .and_then(|object| object.get("uri"))
        .and_then(JsonValue::as_str)
    else {
        return jsonrpc_error(id, JSONRPC_INVALID_PARAMS, "Resource URI is required.");
    };
    match read_resource(state, uri) {
        Ok(contents) => jsonrpc_result(id, &json!({ "contents": contents })),
        Err((code, message)) => jsonrpc_error(id, code, &message),
    }
}

/// Handles a single JSON-RPC 2.0 request or notification object.
fn handle_single_object(state: &ServerState, object: &JsonMap<String, JsonValue>) -> McpOutcome {
    let has_id = object.contains_key("id");
    let id = object.get("id").unwrap_or(&JsonValue::Null);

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

    let Some(method) = object.get("method").and_then(JsonValue::as_str) else {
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

    if !is_valid_jsonrpc_id(id) {
        return McpOutcome::Response {
            initialize_succeeded: false,
            payload: jsonrpc_error(
                &JsonValue::Null,
                JSONRPC_INVALID_REQUEST,
                "Field id must be a string, number, or null.",
            ),
        };
    }

    let params = object.get("params").unwrap_or(&JsonValue::Null);
    let (initialize_succeeded, payload) = dispatch_method(state, id, method, params);
    McpOutcome::Response {
        initialize_succeeded,
        payload,
    }
}

/// Handles `tools/call` parameter validation and delegation to [`call_tool`].
fn handle_tools_call(state: &ServerState, id: &JsonValue, params: &JsonValue) -> JsonValue {
    let Some(object) = params.as_object() else {
        return jsonrpc_error(
            id,
            JSONRPC_INVALID_PARAMS,
            "Tool call parameters must be an object.",
        );
    };
    let Some(tool_name) = object.get("name").and_then(JsonValue::as_str) else {
        return jsonrpc_error(id, JSONRPC_INVALID_PARAMS, "Tool name is required.");
    };
    let arguments = match object.get("arguments") {
        None | Some(JsonValue::Null) => JsonValue::Object(JsonMap::new()),
        Some(value @ JsonValue::Object(_)) => value.clone(),
        Some(_) => {
            return jsonrpc_error(
                id,
                JSONRPC_INVALID_PARAMS,
                "Tool arguments must be a JSON object.",
            );
        }
    };

    match call_tool(state, tool_name, arguments) {
        Ok(result) => jsonrpc_result(id, &result),
        Err((code, message)) => jsonrpc_error(id, code, &message),
    }
}

/// Returns true when a JSON-RPC `id` is a string, integer/number, or null.
const fn is_valid_jsonrpc_id(id: &JsonValue) -> bool {
    matches!(
        id,
        JsonValue::Null | JsonValue::Number(_) | JsonValue::String(_)
    )
}
