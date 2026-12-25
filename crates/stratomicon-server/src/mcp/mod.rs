// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Stateless Model Context Protocol (MCP) `2026-07-28` JSON-RPC 2.0 dispatcher over [`ServerState`].

mod protocol;
mod resources;
mod tools;

use std::sync::OnceLock;

use axum::http::StatusCode;
use serde_json::{json, Map as JsonMap, Value as JsonValue};

use crate::error::{
    ServerError, JSONRPC_INVALID_PARAMS, JSONRPC_INVALID_REQUEST, JSONRPC_METHOD_NOT_FOUND,
    JSONRPC_PARSE_ERROR, MCP_HEADER_MISMATCH, MCP_UNSUPPORTED_PROTOCOL_VERSION,
};
use crate::mcp::protocol::{
    build_cacheable_result, build_discover_result, format_initialize_diagnostic,
    is_valid_request_id, jsonrpc_error, jsonrpc_result, validate_request_meta, CacheScope,
    LIVE_CACHE_TTL_MS, MCP_NAME_HEADER_NAME, MCP_PROTOCOL_VERSION_HEADER_NAME, STATIC_CACHE_TTL_MS,
};
use crate::mcp::resources::{
    get_prompt, list_prompts, list_resource_templates, list_resources, read_resource,
};
use crate::mcp::tools::{call_tool, list_tool_definitions};
use crate::state::ServerState;

pub(crate) use crate::mcp::protocol::jsonrpc_error as build_jsonrpc_error;
pub use crate::mcp::protocol::{
    McpHttpHeaderContext, McpOutcome, MAX_MCP_HEADER_VALUE_BYTES, MAX_MCP_MESSAGE_BYTES,
    MAX_MCP_META_ENTRIES, MAX_MCP_META_KEY_BYTES, MCP_PROTOCOL_VERSION,
};

/// Cached pre-serialized JSON string for static `server/discover` results.
static STATIC_DISCOVER_JSON: OnceLock<String> = OnceLock::new();

/// Cached JSON value for static `server/discover` results.
static STATIC_DISCOVER_VALUE: OnceLock<JsonValue> = OnceLock::new();

/// Cached pre-serialized JSON string for static `prompts/list` results.
static STATIC_PROMPTS_JSON: OnceLock<String> = OnceLock::new();

/// Cached JSON value for static `prompts/list` results.
static STATIC_PROMPTS_VALUE: OnceLock<JsonValue> = OnceLock::new();

/// Cached pre-serialized JSON string for static `resources/templates/list` results.
static STATIC_RESOURCE_TEMPLATES_JSON: OnceLock<String> = OnceLock::new();

/// Cached JSON value for static `resources/templates/list` results.
static STATIC_RESOURCE_TEMPLATES_VALUE: OnceLock<JsonValue> = OnceLock::new();

/// Cached pre-serialized JSON string for static `tools/list` results.
static STATIC_TOOLS_LIST_JSON: OnceLock<String> = OnceLock::new();

/// Cached JSON value for static `tools/list` results.
static STATIC_TOOLS_LIST_VALUE: OnceLock<JsonValue> = OnceLock::new();

/// Validated MCP request requiring live [`ServerState`] / `CoreApi` execution on a blocking worker.
pub(crate) enum LiveMcpRequest {
    PromptsGet {
        arguments: Option<JsonMap<String, JsonValue>>,
        id: JsonValue,
        prompt_name: String,
    },
    ResourcesList {
        id: JsonValue,
    },
    ResourcesRead {
        id: JsonValue,
        uri: String,
    },
    ToolsCall {
        arguments: JsonValue,
        id: JsonValue,
        tool_name: String,
    },
}

/// Outcome of pure in-memory MCP parsing and deterministic Step 1–9 envelope validation.
pub(crate) enum McpDispatchPlan {
    /// Request resolved completely in memory without locking `CoreApi`.
    Immediate(McpWireOutcome),
    /// Validated request requiring live `CoreApi` / vault execution.
    Live(LiveMcpRequest),
}

/// Wire-optimized MCP dispatch outcome supporting zero-clone static responses on HTTP and stdio.
pub(crate) enum McpWireOutcome {
    /// Accepted notification requiring no JSON-RPC response.
    NoResponse,
    /// Dynamic JSON-RPC 2.0 response or error payload.
    Response {
        http_status: StatusCode,
        payload: JsonValue,
    },
    /// Cached static `result` paired with a validated `RequestId`.
    StaticResult {
        id: JsonValue,
        result: StaticMcpResult,
    },
}

impl McpWireOutcome {
    /// Converts this internal wire outcome into the public [`McpOutcome`] enum.
    fn into_public_outcome(self) -> McpOutcome {
        match self {
            Self::NoResponse => McpOutcome::NoResponse,
            Self::Response {
                http_status,
                payload,
            } => McpOutcome::Response {
                http_status,
                payload,
            },
            Self::StaticResult { id, result } => McpOutcome::Response {
                http_status: StatusCode::OK,
                payload: jsonrpc_result(id, result.as_json_value().clone()),
            },
        }
    }
}

/// Static caller-independent MCP `2026-07-28` result cached once for zero-rebuild dispatch.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) enum StaticMcpResult {
    Discover,
    PromptsList,
    ResourceTemplatesList,
    ToolsList,
}

impl StaticMcpResult {
    /// Returns the cached pre-serialized JSON string of this static `result` object.
    #[must_use]
    pub(crate) fn as_json_str(self) -> &'static str {
        match self {
            Self::Discover => STATIC_DISCOVER_JSON.get_or_init(|| {
                serde_json::to_string(self.as_json_value()).unwrap_or_else(|_| "{}".to_owned())
            }),
            Self::PromptsList => STATIC_PROMPTS_JSON.get_or_init(|| {
                serde_json::to_string(self.as_json_value()).unwrap_or_else(|_| "{}".to_owned())
            }),
            Self::ResourceTemplatesList => STATIC_RESOURCE_TEMPLATES_JSON.get_or_init(|| {
                serde_json::to_string(self.as_json_value()).unwrap_or_else(|_| "{}".to_owned())
            }),
            Self::ToolsList => STATIC_TOOLS_LIST_JSON.get_or_init(|| {
                serde_json::to_string(self.as_json_value()).unwrap_or_else(|_| "{}".to_owned())
            }),
        }
    }

    /// Returns the cached [`JsonValue`] of this static `result` object.
    #[must_use]
    pub(crate) fn as_json_value(self) -> &'static JsonValue {
        match self {
            Self::Discover => STATIC_DISCOVER_VALUE.get_or_init(build_discover_result),
            Self::PromptsList => STATIC_PROMPTS_VALUE.get_or_init(|| {
                let mut fields = JsonMap::with_capacity(5);
                fields.insert(
                    "prompts".to_owned(),
                    JsonValue::Array(list_prompts().to_vec()),
                );
                build_cacheable_result(fields, STATIC_CACHE_TTL_MS, CacheScope::Public)
            }),
            Self::ResourceTemplatesList => STATIC_RESOURCE_TEMPLATES_VALUE.get_or_init(|| {
                let mut fields = JsonMap::with_capacity(5);
                fields.insert(
                    "resourceTemplates".to_owned(),
                    JsonValue::Array(list_resource_templates().to_vec()),
                );
                build_cacheable_result(fields, STATIC_CACHE_TTL_MS, CacheScope::Public)
            }),
            Self::ToolsList => STATIC_TOOLS_LIST_VALUE.get_or_init(|| {
                let mut fields = JsonMap::with_capacity(5);
                fields.insert(
                    "tools".to_owned(),
                    JsonValue::Array(list_tool_definitions().to_vec()),
                );
                build_cacheable_result(fields, STATIC_CACHE_TTL_MS, CacheScope::Public)
            }),
        }
    }
}

/// Parses and dispatches a raw UTF-8 JSON-RPC 2.0 MCP payload arriving over Streamable HTTP (`POST /mcp`).
#[must_use]
pub fn handle_mcp_http_message(
    state: &ServerState,
    http_headers: &McpHttpHeaderContext,
    raw_message: &[u8],
) -> McpOutcome {
    run_plan_sync(state, prepare_mcp_http_message(http_headers, raw_message))
}

/// Parses and dispatches a raw UTF-8 JSON-RPC 2.0 MCP payload without an HTTP header layer (`stdio`).
#[must_use]
pub fn handle_mcp_raw_message(state: &ServerState, raw_message: &[u8]) -> McpOutcome {
    run_plan_sync(state, prepare_mcp_raw_message(raw_message))
}

/// Dispatches an already-parsed JSON-RPC 2.0 MCP value without an HTTP header layer.
#[must_use]
pub fn handle_mcp_value(state: &ServerState, value: JsonValue) -> McpOutcome {
    run_plan_sync(state, prepare_mcp_value_with_headers(None, value))
}

/// Encodes a validated `RequestId` and cached static `result` into a complete JSON-RPC 2.0 byte
/// buffer (with room for one trailing newline) without cloning or re-serializing the static tree.
///
/// # Errors
///
/// Returns [`ServerError::StateUnavailable`] if serializing the request ID fails.
pub(crate) fn encode_static_jsonrpc_result(
    id: &JsonValue,
    result: StaticMcpResult,
) -> Result<Vec<u8>, ServerError> {
    let id_json = serde_json::to_string(id).map_err(|_| ServerError::StateUnavailable)?;
    let result_json = result.as_json_str();
    let prefix = br#"{"jsonrpc":"2.0","id":"#;
    let middle = br#","result":"#;
    let suffix = b"}";
    let capacity = prefix
        .len()
        .saturating_add(id_json.len())
        .saturating_add(middle.len())
        .saturating_add(result_json.len())
        .saturating_add(suffix.len())
        .saturating_add(1);
    let mut bytes = Vec::with_capacity(capacity);
    bytes.extend_from_slice(prefix);
    bytes.extend_from_slice(id_json.as_bytes());
    bytes.extend_from_slice(middle);
    bytes.extend_from_slice(result_json.as_bytes());
    bytes.extend_from_slice(suffix);
    Ok(bytes)
}

/// Executes a pre-validated [`LiveMcpRequest`] against live [`ServerState`] / `CoreApi`.
#[must_use]
pub(crate) fn execute_live_mcp_request(
    state: &ServerState,
    request: LiveMcpRequest,
) -> McpWireOutcome {
    match request {
        LiveMcpRequest::PromptsGet {
            arguments,
            id,
            prompt_name,
        } => match get_prompt(state, &prompt_name, arguments.as_ref()) {
            Ok(result) => McpWireOutcome::Response {
                http_status: StatusCode::OK,
                payload: jsonrpc_result(id, result),
            },
            Err(error) => wire_error_outcome(
                StatusCode::OK,
                Some(id),
                error.code,
                &error.message,
                error.data,
            ),
        },
        LiveMcpRequest::ResourcesList { id } => match list_resources(state) {
            Ok(items) => {
                let mut fields = JsonMap::with_capacity(5);
                fields.insert("resources".to_owned(), JsonValue::Array(items));
                McpWireOutcome::Response {
                    http_status: StatusCode::OK,
                    payload: jsonrpc_result(
                        id,
                        build_cacheable_result(fields, LIVE_CACHE_TTL_MS, CacheScope::Private),
                    ),
                }
            }
            Err(error) => wire_error_outcome(
                StatusCode::OK,
                Some(id),
                error.code,
                &error.message,
                error.data,
            ),
        },
        LiveMcpRequest::ResourcesRead { id, uri } => match read_resource(state, &uri) {
            Ok(contents) => {
                let mut fields = JsonMap::with_capacity(5);
                fields.insert("contents".to_owned(), JsonValue::Array(contents));
                McpWireOutcome::Response {
                    http_status: StatusCode::OK,
                    payload: jsonrpc_result(
                        id,
                        build_cacheable_result(fields, LIVE_CACHE_TTL_MS, CacheScope::Private),
                    ),
                }
            }
            Err(error) => wire_error_outcome(
                StatusCode::OK,
                Some(id),
                error.code,
                &error.message,
                error.data,
            ),
        },
        LiveMcpRequest::ToolsCall {
            arguments,
            id,
            tool_name,
        } => match call_tool(state, &tool_name, arguments) {
            Ok(result) => McpWireOutcome::Response {
                http_status: StatusCode::OK,
                payload: jsonrpc_result(id, result),
            },
            Err(error) => wire_error_outcome(
                StatusCode::OK,
                Some(id),
                error.code,
                &error.message,
                error.data,
            ),
        },
    }
}

/// Parses and validates a raw Streamable HTTP MCP frame inline without locking `CoreApi`.
#[must_use]
pub(crate) fn prepare_mcp_http_message(
    http_headers: &McpHttpHeaderContext,
    raw_message: &[u8],
) -> McpDispatchPlan {
    prepare_mcp_raw_with_headers(Some(http_headers), raw_message)
}

/// Parses and validates a raw `stdio` MCP frame inline without locking `CoreApi`.
#[must_use]
pub(crate) fn prepare_mcp_raw_message(raw_message: &[u8]) -> McpDispatchPlan {
    prepare_mcp_raw_with_headers(None, raw_message)
}

/// Parses raw UTF-8 JSON (Steps 1–2) and delegates to single-message validation.
fn prepare_mcp_raw_with_headers(
    http_headers: Option<&McpHttpHeaderContext>,
    raw_message: &[u8],
) -> McpDispatchPlan {
    if raw_message.len() > MAX_MCP_MESSAGE_BYTES {
        return McpDispatchPlan::Immediate(wire_error_outcome(
            StatusCode::BAD_REQUEST,
            None,
            JSONRPC_INVALID_REQUEST,
            "MCP message exceeds maximum permitted byte size.",
            None,
        ));
    }

    let Ok(raw_text) = std::str::from_utf8(raw_message) else {
        return McpDispatchPlan::Immediate(wire_error_outcome(
            StatusCode::BAD_REQUEST,
            None,
            JSONRPC_PARSE_ERROR,
            "Message body must be valid UTF-8 JSON.",
            None,
        ));
    };
    let parsed: JsonValue = match serde_json::from_str(raw_text) {
        Ok(value) => value,
        Err(_) => {
            return McpDispatchPlan::Immediate(wire_error_outcome(
                StatusCode::BAD_REQUEST,
                None,
                JSONRPC_PARSE_ERROR,
                "Message body is not valid JSON.",
                None,
            ));
        }
    };

    prepare_mcp_value_with_headers(http_headers, parsed)
}

/// Validates a parsed single JSON-RPC 2.0 payload (Steps 3–9) without touching `CoreApi`.
fn prepare_mcp_value_with_headers(
    http_headers: Option<&McpHttpHeaderContext>,
    value: JsonValue,
) -> McpDispatchPlan {
    let JsonValue::Object(object) = value else {
        return McpDispatchPlan::Immediate(wire_error_outcome(
            StatusCode::BAD_REQUEST,
            None,
            JSONRPC_INVALID_REQUEST,
            "JSON-RPC payload must be a single JSON object.",
            None,
        ));
    };
    prepare_single_object(http_headers, object)
}

/// Validates `prompts/get` Step 9 parameter envelope and HTTP `Mcp-Name` consistency.
fn prepare_prompts_get(
    http_headers: Option<&McpHttpHeaderContext>,
    id: JsonValue,
    mut params: JsonMap<String, JsonValue>,
) -> McpDispatchPlan {
    let Some(JsonValue::String(prompt_name)) = params.remove("name") else {
        return McpDispatchPlan::Immediate(wire_error_outcome(
            StatusCode::OK,
            Some(id),
            JSONRPC_INVALID_PARAMS,
            "Prompt name must be a string.",
            None,
        ));
    };
    if let Err(outcome) = verify_http_mcp_name(http_headers, &id, &prompt_name) {
        return McpDispatchPlan::Immediate(outcome);
    }
    if params.contains_key("requestState") {
        return McpDispatchPlan::Immediate(wire_error_outcome(
            StatusCode::OK,
            Some(id),
            JSONRPC_INVALID_PARAMS,
            "Multi round-trip requestState tokens are not supported.",
            None,
        ));
    }

    let arguments = match params.remove("arguments") {
        None => None,
        Some(JsonValue::Object(map)) => {
            if !map.values().all(JsonValue::is_string) {
                return McpDispatchPlan::Immediate(wire_error_outcome(
                    StatusCode::OK,
                    Some(id),
                    JSONRPC_INVALID_PARAMS,
                    "Prompt arguments values must all be strings.",
                    None,
                ));
            }
            Some(map)
        }
        Some(_) => {
            return McpDispatchPlan::Immediate(wire_error_outcome(
                StatusCode::OK,
                Some(id),
                JSONRPC_INVALID_PARAMS,
                "Prompt arguments must be a JSON object of strings.",
                None,
            ));
        }
    };

    McpDispatchPlan::Live(LiveMcpRequest::PromptsGet {
        arguments,
        id,
        prompt_name,
    })
}

/// Validates `resources/read` Step 9 parameter envelope and HTTP `Mcp-Name` consistency.
fn prepare_resources_read(
    http_headers: Option<&McpHttpHeaderContext>,
    id: JsonValue,
    mut params: JsonMap<String, JsonValue>,
) -> McpDispatchPlan {
    let Some(JsonValue::String(uri)) = params.remove("uri") else {
        return McpDispatchPlan::Immediate(wire_error_outcome(
            StatusCode::OK,
            Some(id),
            JSONRPC_INVALID_PARAMS,
            "Resource URI must be a string.",
            None,
        ));
    };
    if let Err(outcome) = verify_http_mcp_name(http_headers, &id, &uri) {
        return McpDispatchPlan::Immediate(outcome);
    }
    if params.contains_key("requestState") {
        return McpDispatchPlan::Immediate(wire_error_outcome(
            StatusCode::OK,
            Some(id),
            JSONRPC_INVALID_PARAMS,
            "Multi round-trip requestState tokens are not supported.",
            None,
        ));
    }

    McpDispatchPlan::Live(LiveMcpRequest::ResourcesRead { id, uri })
}

/// Validates and routes one JSON-RPC 2.0 request or notification object (Steps 3–9).
fn prepare_single_object(
    http_headers: Option<&McpHttpHeaderContext>,
    mut object: JsonMap<String, JsonValue>,
) -> McpDispatchPlan {
    let request_id = match object.remove("id") {
        None => None,
        Some(raw_id) if is_valid_request_id(&raw_id) => Some(raw_id),
        Some(_) => {
            return McpDispatchPlan::Immediate(wire_error_outcome(
                StatusCode::BAD_REQUEST,
                None,
                JSONRPC_INVALID_REQUEST,
                "Field id must be a string or integer (null is not permitted).",
                None,
            ));
        }
    };

    if object.get("jsonrpc").and_then(JsonValue::as_str) != Some("2.0") {
        return McpDispatchPlan::Immediate(wire_error_outcome(
            StatusCode::BAD_REQUEST,
            request_id,
            JSONRPC_INVALID_REQUEST,
            "Field jsonrpc must be \"2.0\".",
            None,
        ));
    }
    if object.contains_key("result") || object.contains_key("error") {
        return McpDispatchPlan::Immediate(wire_error_outcome(
            StatusCode::BAD_REQUEST,
            request_id,
            JSONRPC_INVALID_REQUEST,
            "Client-sent JSON-RPC responses and hybrid message objects are not permitted.",
            None,
        ));
    }
    let Some(JsonValue::String(method)) = object.remove("method") else {
        return McpDispatchPlan::Immediate(wire_error_outcome(
            StatusCode::BAD_REQUEST,
            request_id,
            JSONRPC_INVALID_REQUEST,
            "Field method must be a string.",
            None,
        ));
    };

    let raw_params = object.remove("params");
    let Some(id) = request_id else {
        return McpDispatchPlan::Immediate(validate_notification(
            http_headers,
            &method,
            raw_params.as_ref(),
        ));
    };

    if let Err(outcome) =
        validate_request_headers_and_version(http_headers, &id, &method, raw_params.as_ref())
    {
        return McpDispatchPlan::Immediate(outcome);
    }

    let Some(JsonValue::Object(params)) = raw_params else {
        return McpDispatchPlan::Immediate(wire_error_outcome(
            StatusCode::BAD_REQUEST,
            Some(id),
            JSONRPC_INVALID_PARAMS,
            "Request params must be a JSON object.",
            None,
        ));
    };
    prepare_supported_method(http_headers, id, &method, params)
}

/// Routes a validated `2026-07-28` request across static inline and live `CoreApi` methods (Steps 8–9).
fn prepare_supported_method(
    http_headers: Option<&McpHttpHeaderContext>,
    id: JsonValue,
    method: &str,
    params: JsonMap<String, JsonValue>,
) -> McpDispatchPlan {
    match method {
        "server/discover" => McpDispatchPlan::Immediate(McpWireOutcome::StaticResult {
            id,
            result: StaticMcpResult::Discover,
        }),
        "tools/list" => prepare_static_list_method(id, &params, StaticMcpResult::ToolsList),
        "tools/call" => prepare_tools_call(http_headers, id, params),
        "resources/list" => {
            if params.contains_key("cursor") {
                return McpDispatchPlan::Immediate(cursor_unsupported_outcome(id));
            }
            McpDispatchPlan::Live(LiveMcpRequest::ResourcesList { id })
        }
        "resources/templates/list" => {
            prepare_static_list_method(id, &params, StaticMcpResult::ResourceTemplatesList)
        }
        "resources/read" => prepare_resources_read(http_headers, id, params),
        "prompts/list" => prepare_static_list_method(id, &params, StaticMcpResult::PromptsList),
        "prompts/get" => prepare_prompts_get(http_headers, id, params),
        _ => {
            let message =
                format_initialize_diagnostic(method, "Requested MCP method was not found.");
            McpDispatchPlan::Immediate(wire_error_outcome(
                StatusCode::NOT_FOUND,
                Some(id),
                JSONRPC_METHOD_NOT_FOUND,
                &message,
                None,
            ))
        }
    }
}

/// Validates list-method pagination guardrails (`cursor` rejected) and returns a cached static result.
fn prepare_static_list_method(
    id: JsonValue,
    params: &JsonMap<String, JsonValue>,
    result: StaticMcpResult,
) -> McpDispatchPlan {
    if params.contains_key("cursor") {
        return McpDispatchPlan::Immediate(cursor_unsupported_outcome(id));
    }
    McpDispatchPlan::Immediate(McpWireOutcome::StaticResult { id, result })
}

/// Validates `tools/call` Step 9 parameter envelope and HTTP `Mcp-Name` consistency.
fn prepare_tools_call(
    http_headers: Option<&McpHttpHeaderContext>,
    id: JsonValue,
    mut params: JsonMap<String, JsonValue>,
) -> McpDispatchPlan {
    let Some(JsonValue::String(tool_name)) = params.remove("name") else {
        return McpDispatchPlan::Immediate(wire_error_outcome(
            StatusCode::OK,
            Some(id),
            JSONRPC_INVALID_PARAMS,
            "Tool name must be a string.",
            None,
        ));
    };
    if let Err(outcome) = verify_http_mcp_name(http_headers, &id, &tool_name) {
        return McpDispatchPlan::Immediate(outcome);
    }
    if params.contains_key("requestState") {
        return McpDispatchPlan::Immediate(wire_error_outcome(
            StatusCode::OK,
            Some(id),
            JSONRPC_INVALID_PARAMS,
            "Multi round-trip requestState tokens are not supported.",
            None,
        ));
    }

    let arguments = match params.remove("arguments") {
        None => JsonValue::Object(JsonMap::new()),
        Some(value @ JsonValue::Object(_)) => value,
        Some(_) => {
            return McpDispatchPlan::Immediate(wire_error_outcome(
                StatusCode::OK,
                Some(id),
                JSONRPC_INVALID_PARAMS,
                "Tool arguments must be a JSON object.",
                None,
            ));
        }
    };

    McpDispatchPlan::Live(LiveMcpRequest::ToolsCall {
        arguments,
        id,
        tool_name,
    })
}

/// Builds the `-32602` error returned when any `*/list` method supplies a `cursor` key.
fn cursor_unsupported_outcome(id: JsonValue) -> McpWireOutcome {
    wire_error_outcome(
        StatusCode::OK,
        Some(id),
        JSONRPC_INVALID_PARAMS,
        "Pagination cursor is not supported by this server.",
        None,
    )
}

/// Executes a [`McpDispatchPlan`] synchronously and projects it into [`McpOutcome`].
fn run_plan_sync(state: &ServerState, plan: McpDispatchPlan) -> McpOutcome {
    let wire = match plan {
        McpDispatchPlan::Immediate(immediate) => immediate,
        McpDispatchPlan::Live(live_request) => execute_live_mcp_request(state, live_request),
    };
    wire.into_public_outcome()
}

/// Validates a JSON-RPC 2.0 notification (Step 3).
fn validate_notification(
    http_headers: Option<&McpHttpHeaderContext>,
    method: &str,
    raw_params: Option<&JsonValue>,
) -> McpWireOutcome {
    if let Some(params) = raw_params {
        if !params.is_object() {
            return wire_error_outcome(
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
            return wire_error_outcome(
                StatusCode::BAD_REQUEST,
                None,
                MCP_HEADER_MISMATCH,
                message,
                Some(json!({ "header": header_name })),
            );
        }
    }
    McpWireOutcome::NoResponse
}

/// Runs deterministic validation Steps 4, 5, 6, and 7 (plus Step 10 legacy `initialize` notice).
fn validate_request_headers_and_version(
    http_headers: Option<&McpHttpHeaderContext>,
    id: &JsonValue,
    method: &str,
    raw_params: Option<&JsonValue>,
) -> Result<(), McpWireOutcome> {
    if let Some(headers) = http_headers {
        if let Err((header_name, base_message)) = headers.validate_for_request(method) {
            let message = format_initialize_diagnostic(method, base_message);
            return Err(wire_error_outcome(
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
        return Err(wire_error_outcome(
            StatusCode::BAD_REQUEST,
            Some(id.clone()),
            JSONRPC_INVALID_PARAMS,
            &message,
            None,
        ));
    };

    let meta = validate_request_meta(params).map_err(|base_message| {
        let message = format_initialize_diagnostic(method, base_message);
        wire_error_outcome(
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
            return Err(wire_error_outcome(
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
        return Err(wire_error_outcome(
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
) -> Result<(), McpWireOutcome> {
    let Some(headers) = http_headers else {
        return Ok(());
    };
    if headers.decoded_name() == Some(expected_name) {
        return Ok(());
    }
    Err(wire_error_outcome(
        StatusCode::BAD_REQUEST,
        Some(id.clone()),
        MCP_HEADER_MISMATCH,
        "Mcp-Name header does not match the JSON-RPC target name or URI.",
        Some(json!({ "header": MCP_NAME_HEADER_NAME })),
    ))
}

/// Constructs an [`McpWireOutcome::Response`] carrying a JSON-RPC error object and HTTP status.
fn wire_error_outcome(
    http_status: StatusCode,
    id: Option<JsonValue>,
    code: i64,
    message: &str,
    data: Option<JsonValue>,
) -> McpWireOutcome {
    McpWireOutcome::Response {
        http_status,
        payload: jsonrpc_error(id, code, message, data),
    }
}
