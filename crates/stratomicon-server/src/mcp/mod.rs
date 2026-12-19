// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Stateless Model Context Protocol (MCP) `2026-07-28` JSON-RPC 2.0 dispatcher over [`ServerState`].

mod protocol;
mod resources;
mod tools;

use axum::http::StatusCode;
use serde_json::{json, Map as JsonMap, Value as JsonValue};

use crate::error::{
    JSONRPC_INVALID_PARAMS, JSONRPC_INVALID_REQUEST, JSONRPC_METHOD_NOT_FOUND, JSONRPC_PARSE_ERROR,
    MCP_HEADER_MISMATCH, MCP_UNSUPPORTED_PROTOCOL_VERSION,
};
use crate::mcp::protocol::{
    build_cacheable_result, build_discover_result, format_initialize_diagnostic,
    is_valid_request_id, jsonrpc_error_outcome, jsonrpc_result, validate_request_meta, CacheScope,
    LIVE_CACHE_TTL_MS, MCP_NAME_HEADER_NAME, MCP_PROTOCOL_VERSION_HEADER_NAME, STATIC_CACHE_TTL_MS,
};
use crate::mcp::resources::{
    get_prompt, list_prompts, list_resource_templates, list_resources, read_resource,
};
use crate::mcp::tools::{call_tool, list_tool_definitions};
use crate::state::ServerState;

pub(crate) use crate::mcp::protocol::jsonrpc_error;
pub use crate::mcp::protocol::{
    McpHttpHeaderContext, McpOutcome, MAX_MCP_HEADER_VALUE_BYTES, MAX_MCP_MESSAGE_BYTES,
    MAX_MCP_META_ENTRIES, MAX_MCP_META_KEY_BYTES, MCP_PROTOCOL_VERSION,
};

/// Parses and dispatches a raw UTF-8 JSON-RPC 2.0 MCP payload arriving over Streamable HTTP (`POST /mcp`).
#[must_use]
pub fn handle_mcp_http_message(
    state: &ServerState,
    http_headers: &McpHttpHeaderContext,
    raw_message: &[u8],
) -> McpOutcome {
    handle_mcp_raw_with_headers(state, Some(http_headers), raw_message)
}

/// Parses and dispatches a raw UTF-8 JSON-RPC 2.0 MCP payload without an HTTP header layer (`stdio`).
#[must_use]
pub fn handle_mcp_raw_message(state: &ServerState, raw_message: &[u8]) -> McpOutcome {
    handle_mcp_raw_with_headers(state, None, raw_message)
}

/// Dispatches an already-parsed JSON-RPC 2.0 MCP value without an HTTP header layer.
#[must_use]
pub fn handle_mcp_value(state: &ServerState, value: JsonValue) -> McpOutcome {
    handle_mcp_value_with_headers(state, None, value)
}

/// Dispatches a validated `2026-07-28` RPC request across the 8 supported methods (Steps 8–9).
fn dispatch_supported_method(
    state: &ServerState,
    http_headers: Option<&McpHttpHeaderContext>,
    id: JsonValue,
    method: &str,
    params: JsonMap<String, JsonValue>,
) -> McpOutcome {
    match method {
        "server/discover" => McpOutcome::Response {
            http_status: StatusCode::OK,
            payload: jsonrpc_result(id, build_discover_result()),
        },
        "tools/list" => handle_list_method(id, &params, || {
            let mut fields = JsonMap::with_capacity(5);
            fields.insert(
                "tools".to_owned(),
                JsonValue::Array(list_tool_definitions().to_vec()),
            );
            Ok(build_cacheable_result(
                fields,
                STATIC_CACHE_TTL_MS,
                CacheScope::Public,
            ))
        }),
        "tools/call" => handle_tools_call(state, http_headers, id, params),
        "resources/list" => handle_list_method(id, &params, || {
            let items = list_resources(state)?;
            let mut fields = JsonMap::with_capacity(5);
            fields.insert("resources".to_owned(), JsonValue::Array(items));
            Ok(build_cacheable_result(
                fields,
                LIVE_CACHE_TTL_MS,
                CacheScope::Private,
            ))
        }),
        "resources/templates/list" => handle_list_method(id, &params, || {
            let mut fields = JsonMap::with_capacity(5);
            fields.insert(
                "resourceTemplates".to_owned(),
                JsonValue::Array(list_resource_templates().to_vec()),
            );
            Ok(build_cacheable_result(
                fields,
                STATIC_CACHE_TTL_MS,
                CacheScope::Public,
            ))
        }),
        "resources/read" => handle_resources_read(state, http_headers, id, params),
        "prompts/list" => handle_list_method(id, &params, || {
            let mut fields = JsonMap::with_capacity(5);
            fields.insert(
                "prompts".to_owned(),
                JsonValue::Array(list_prompts().to_vec()),
            );
            Ok(build_cacheable_result(
                fields,
                STATIC_CACHE_TTL_MS,
                CacheScope::Public,
            ))
        }),
        "prompts/get" => handle_prompts_get(state, http_headers, id, params),
        _ => {
            let message =
                format_initialize_diagnostic(method, "Requested MCP method was not found.");
            jsonrpc_error_outcome(
                StatusCode::NOT_FOUND,
                Some(id),
                JSONRPC_METHOD_NOT_FOUND,
                &message,
                None,
            )
        }
    }
}

/// Validates list-method pagination guardrails (`cursor` rejected) and wraps the result.
fn handle_list_method<F>(
    id: JsonValue,
    params: &JsonMap<String, JsonValue>,
    build_result: F,
) -> McpOutcome
where
    F: FnOnce() -> Result<JsonValue, crate::error::McpRpcError>,
{
    if params.contains_key("cursor") {
        return jsonrpc_error_outcome(
            StatusCode::OK,
            Some(id),
            JSONRPC_INVALID_PARAMS,
            "Pagination cursor is not supported by this server.",
            None,
        );
    }
    match build_result() {
        Ok(result) => McpOutcome::Response {
            http_status: StatusCode::OK,
            payload: jsonrpc_result(id, result),
        },
        Err(error) => jsonrpc_error_outcome(
            StatusCode::OK,
            Some(id),
            error.code,
            &error.message,
            error.data,
        ),
    }
}

/// Parses raw UTF-8 JSON (Steps 1–2) and delegates to single-message validation.
fn handle_mcp_raw_with_headers(
    state: &ServerState,
    http_headers: Option<&McpHttpHeaderContext>,
    raw_message: &[u8],
) -> McpOutcome {
    if raw_message.len() > MAX_MCP_MESSAGE_BYTES {
        return jsonrpc_error_outcome(
            StatusCode::BAD_REQUEST,
            None,
            JSONRPC_INVALID_REQUEST,
            "MCP message exceeds maximum permitted byte size.",
            None,
        );
    }

    let Ok(raw_text) = std::str::from_utf8(raw_message) else {
        return jsonrpc_error_outcome(
            StatusCode::BAD_REQUEST,
            None,
            JSONRPC_PARSE_ERROR,
            "Message body must be valid UTF-8 JSON.",
            None,
        );
    };
    let parsed: JsonValue = match serde_json::from_str(raw_text) {
        Ok(value) => value,
        Err(_) => {
            return jsonrpc_error_outcome(
                StatusCode::BAD_REQUEST,
                None,
                JSONRPC_PARSE_ERROR,
                "Message body is not valid JSON.",
                None,
            );
        }
    };

    handle_mcp_value_with_headers(state, http_headers, parsed)
}

/// Validates a parsed single JSON-RPC 2.0 payload (Steps 3–9).
fn handle_mcp_value_with_headers(
    state: &ServerState,
    http_headers: Option<&McpHttpHeaderContext>,
    value: JsonValue,
) -> McpOutcome {
    let JsonValue::Object(object) = value else {
        return jsonrpc_error_outcome(
            StatusCode::BAD_REQUEST,
            None,
            JSONRPC_INVALID_REQUEST,
            "JSON-RPC payload must be a single JSON object.",
            None,
        );
    };
    handle_single_object(state, http_headers, object)
}

/// Handles `prompts/get` Step 9 parameter validation, HTTP `Mcp-Name` check, and prompt resolution.
fn handle_prompts_get(
    state: &ServerState,
    http_headers: Option<&McpHttpHeaderContext>,
    id: JsonValue,
    mut params: JsonMap<String, JsonValue>,
) -> McpOutcome {
    let Some(JsonValue::String(prompt_name)) = params.remove("name") else {
        return jsonrpc_error_outcome(
            StatusCode::OK,
            Some(id),
            JSONRPC_INVALID_PARAMS,
            "Prompt name must be a string.",
            None,
        );
    };
    if let Err(outcome) = verify_http_mcp_name(http_headers, &id, &prompt_name) {
        return outcome;
    }
    if params.contains_key("requestState") {
        return jsonrpc_error_outcome(
            StatusCode::OK,
            Some(id),
            JSONRPC_INVALID_PARAMS,
            "Multi round-trip requestState tokens are not supported.",
            None,
        );
    }

    let arguments = match params.remove("arguments") {
        None => None,
        Some(JsonValue::Object(map)) => {
            if !map.values().all(JsonValue::is_string) {
                return jsonrpc_error_outcome(
                    StatusCode::OK,
                    Some(id),
                    JSONRPC_INVALID_PARAMS,
                    "Prompt arguments values must all be strings.",
                    None,
                );
            }
            Some(map)
        }
        Some(_) => {
            return jsonrpc_error_outcome(
                StatusCode::OK,
                Some(id),
                JSONRPC_INVALID_PARAMS,
                "Prompt arguments must be a JSON object of strings.",
                None,
            );
        }
    };

    match get_prompt(state, &prompt_name, arguments.as_ref()) {
        Ok(result) => McpOutcome::Response {
            http_status: StatusCode::OK,
            payload: jsonrpc_result(id, result),
        },
        Err(error) => jsonrpc_error_outcome(
            StatusCode::OK,
            Some(id),
            error.code,
            &error.message,
            error.data,
        ),
    }
}

/// Handles `resources/read` Step 9 parameter validation, HTTP `Mcp-Name` check, and resource retrieval.
fn handle_resources_read(
    state: &ServerState,
    http_headers: Option<&McpHttpHeaderContext>,
    id: JsonValue,
    mut params: JsonMap<String, JsonValue>,
) -> McpOutcome {
    let Some(JsonValue::String(uri)) = params.remove("uri") else {
        return jsonrpc_error_outcome(
            StatusCode::OK,
            Some(id),
            JSONRPC_INVALID_PARAMS,
            "Resource URI must be a string.",
            None,
        );
    };
    if let Err(outcome) = verify_http_mcp_name(http_headers, &id, &uri) {
        return outcome;
    }
    if params.contains_key("requestState") {
        return jsonrpc_error_outcome(
            StatusCode::OK,
            Some(id),
            JSONRPC_INVALID_PARAMS,
            "Multi round-trip requestState tokens are not supported.",
            None,
        );
    }

    match read_resource(state, &uri) {
        Ok(contents) => {
            let mut fields = JsonMap::with_capacity(5);
            fields.insert("contents".to_owned(), JsonValue::Array(contents));
            McpOutcome::Response {
                http_status: StatusCode::OK,
                payload: jsonrpc_result(
                    id,
                    build_cacheable_result(fields, LIVE_CACHE_TTL_MS, CacheScope::Private),
                ),
            }
        }
        Err(error) => jsonrpc_error_outcome(
            StatusCode::OK,
            Some(id),
            error.code,
            &error.message,
            error.data,
        ),
    }
}

/// Validates and dispatches one JSON-RPC 2.0 request or notification object (Steps 3–9).
fn handle_single_object(
    state: &ServerState,
    http_headers: Option<&McpHttpHeaderContext>,
    mut object: JsonMap<String, JsonValue>,
) -> McpOutcome {
    let request_id = match object.remove("id") {
        None => None,
        Some(raw_id) if is_valid_request_id(&raw_id) => Some(raw_id),
        Some(_) => {
            return jsonrpc_error_outcome(
                StatusCode::BAD_REQUEST,
                None,
                JSONRPC_INVALID_REQUEST,
                "Field id must be a string or integer (null is not permitted).",
                None,
            );
        }
    };

    if object.get("jsonrpc").and_then(JsonValue::as_str) != Some("2.0") {
        return jsonrpc_error_outcome(
            StatusCode::BAD_REQUEST,
            request_id,
            JSONRPC_INVALID_REQUEST,
            "Field jsonrpc must be \"2.0\".",
            None,
        );
    }
    if object.contains_key("result") || object.contains_key("error") {
        return jsonrpc_error_outcome(
            StatusCode::BAD_REQUEST,
            request_id,
            JSONRPC_INVALID_REQUEST,
            "Client-sent JSON-RPC responses and hybrid message objects are not permitted.",
            None,
        );
    }
    let Some(JsonValue::String(method)) = object.remove("method") else {
        return jsonrpc_error_outcome(
            StatusCode::BAD_REQUEST,
            request_id,
            JSONRPC_INVALID_REQUEST,
            "Field method must be a string.",
            None,
        );
    };

    let raw_params = object.remove("params");
    let Some(id) = request_id else {
        return handle_notification(http_headers, &method, raw_params.as_ref());
    };

    if let Err(outcome) =
        validate_request_headers_and_version(http_headers, &id, &method, raw_params.as_ref())
    {
        return outcome;
    }

    let Some(JsonValue::Object(params)) = raw_params else {
        return jsonrpc_error_outcome(
            StatusCode::BAD_REQUEST,
            Some(id),
            JSONRPC_INVALID_PARAMS,
            "Request params must be a JSON object.",
            None,
        );
    };
    dispatch_supported_method(state, http_headers, id, &method, params)
}

/// Validates a JSON-RPC 2.0 notification (Step 3).
fn handle_notification(
    http_headers: Option<&McpHttpHeaderContext>,
    method: &str,
    raw_params: Option<&JsonValue>,
) -> McpOutcome {
    if let Some(params) = raw_params {
        if !params.is_object() {
            return jsonrpc_error_outcome(
                StatusCode::BAD_REQUEST,
                None,
                JSONRPC_INVALID_REQUEST,
                "Notification params, when present, must be a JSON object.",
                None,
            );
        }
    }
    if let Some(headers) = http_headers {
        if let Err((header_name, message)) = headers.validate_for_notification(method) {
            return jsonrpc_error_outcome(
                StatusCode::BAD_REQUEST,
                None,
                MCP_HEADER_MISMATCH,
                message,
                Some(json!({ "header": header_name })),
            );
        }
    }
    McpOutcome::NoResponse
}

/// Handles `tools/call` Step 9 parameter validation, HTTP `Mcp-Name` check, and tool execution.
fn handle_tools_call(
    state: &ServerState,
    http_headers: Option<&McpHttpHeaderContext>,
    id: JsonValue,
    mut params: JsonMap<String, JsonValue>,
) -> McpOutcome {
    let Some(JsonValue::String(tool_name)) = params.remove("name") else {
        return jsonrpc_error_outcome(
            StatusCode::OK,
            Some(id),
            JSONRPC_INVALID_PARAMS,
            "Tool name must be a string.",
            None,
        );
    };
    if let Err(outcome) = verify_http_mcp_name(http_headers, &id, &tool_name) {
        return outcome;
    }
    if params.contains_key("requestState") {
        return jsonrpc_error_outcome(
            StatusCode::OK,
            Some(id),
            JSONRPC_INVALID_PARAMS,
            "Multi round-trip requestState tokens are not supported.",
            None,
        );
    }

    let arguments = match params.remove("arguments") {
        None => JsonValue::Object(JsonMap::new()),
        Some(value @ JsonValue::Object(_)) => value,
        Some(_) => {
            return jsonrpc_error_outcome(
                StatusCode::OK,
                Some(id),
                JSONRPC_INVALID_PARAMS,
                "Tool arguments must be a JSON object.",
                None,
            );
        }
    };

    match call_tool(state, &tool_name, arguments) {
        Ok(result) => McpOutcome::Response {
            http_status: StatusCode::OK,
            payload: jsonrpc_result(id, result),
        },
        Err(error) => jsonrpc_error_outcome(
            StatusCode::OK,
            Some(id),
            error.code,
            &error.message,
            error.data,
        ),
    }
}

/// Runs deterministic validation Steps 4, 5, 6, and 7 (plus Step 10 legacy `initialize` notice).
fn validate_request_headers_and_version(
    http_headers: Option<&McpHttpHeaderContext>,
    id: &JsonValue,
    method: &str,
    raw_params: Option<&JsonValue>,
) -> Result<(), McpOutcome> {
    if let Some(headers) = http_headers {
        if let Err((header_name, base_message)) = headers.validate_for_request(method) {
            let message = format_initialize_diagnostic(method, base_message);
            return Err(jsonrpc_error_outcome(
                StatusCode::BAD_REQUEST,
                Some(id.clone()),
                MCP_HEADER_MISMATCH,
                &message,
                Some(json!({ "header": header_name })),
            ));
        }
    }

    let Some(JsonValue::Object(params)) = raw_params else {
        let message = format_initialize_diagnostic(
            method,
            "Request params must be a JSON object containing _meta.",
        );
        return Err(jsonrpc_error_outcome(
            StatusCode::BAD_REQUEST,
            Some(id.clone()),
            JSONRPC_INVALID_PARAMS,
            &message,
            None,
        ));
    };

    let meta = validate_request_meta(params).map_err(|base_message| {
        let message = format_initialize_diagnostic(method, base_message);
        jsonrpc_error_outcome(
            StatusCode::BAD_REQUEST,
            Some(id.clone()),
            JSONRPC_INVALID_PARAMS,
            &message,
            None,
        )
    })?;

    if let Some(headers) = http_headers {
        if headers.protocol_version() != Some(meta.protocol_version.as_str()) {
            let message = format_initialize_diagnostic(
                method,
                "MCP-Protocol-Version header does not match params._meta protocolVersion.",
            );
            return Err(jsonrpc_error_outcome(
                StatusCode::BAD_REQUEST,
                Some(id.clone()),
                MCP_HEADER_MISMATCH,
                &message,
                Some(json!({ "header": MCP_PROTOCOL_VERSION_HEADER_NAME })),
            ));
        }
    }

    if meta.protocol_version != MCP_PROTOCOL_VERSION {
        let base_message = format!(
            "Unsupported MCP protocol version; supported version is {MCP_PROTOCOL_VERSION}."
        );
        let message = format_initialize_diagnostic(method, &base_message);
        return Err(jsonrpc_error_outcome(
            StatusCode::BAD_REQUEST,
            Some(id.clone()),
            MCP_UNSUPPORTED_PROTOCOL_VERSION,
            &message,
            Some(json!({
                "supported": [MCP_PROTOCOL_VERSION],
                "requested": meta.protocol_version,
            })),
        ));
    }

    Ok(())
}

/// Verifies decoded HTTP `Mcp-Name` matches the exact body `params.name` or `params.uri` (Step 9b).
fn verify_http_mcp_name(
    http_headers: Option<&McpHttpHeaderContext>,
    id: &JsonValue,
    expected_name: &str,
) -> Result<(), McpOutcome> {
    let Some(headers) = http_headers else {
        return Ok(());
    };
    if headers.decoded_name() == Some(expected_name) {
        return Ok(());
    }
    Err(jsonrpc_error_outcome(
        StatusCode::BAD_REQUEST,
        Some(id.clone()),
        MCP_HEADER_MISMATCH,
        "Mcp-Name header does not match the JSON-RPC target name or URI.",
        Some(json!({ "header": MCP_NAME_HEADER_NAME })),
    ))
}
