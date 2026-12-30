// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Automated parity tests enforcing `docs/contracts/api-contract.json` against live
//! `stratomicon-server` HTTP routes, MCP `2026-07-28` tool schemas and executors, and error codes.

#![forbid(unsafe_code)]

#[cfg(test)]
mod tests {
    use std::collections::{BTreeMap, BTreeSet};
    use std::fs;
    use std::io::Error as IoError;
    use std::path::PathBuf;

    use axum::body::Body;
    use axum::http::{header, Method, Request, StatusCode};
    use serde_json::{json, Map as JsonMap, Value};
    use stratomicon_core::RuntimeMode;
    use stratomicon_protocol::{load_api_contract, OccPolicy};
    use stratomicon_server::{
        build_router, handle_mcp_value, McpOutcome, ServerError, ServerState, MCP_PROTOCOL_VERSION,
    };
    use tower::ServiceExt;

    fn default_mcp_meta() -> Value {
        json!({
            "io.modelcontextprotocol/protocolVersion": MCP_PROTOCOL_VERSION,
            "io.modelcontextprotocol/clientCapabilities": {},
            "io.modelcontextprotocol/clientInfo": {
                "name": "stratomicon-contract-parity-test",
                "version": "1.0.0"
            }
        })
    }

    fn mcp_request(id: i64, method: &str, mut params: JsonMap<String, Value>) -> Value {
        params.insert("_meta".to_owned(), default_mcp_meta());
        let mut envelope = JsonMap::with_capacity(4);
        envelope.insert("jsonrpc".to_owned(), Value::String("2.0".to_owned()));
        envelope.insert("id".to_owned(), json!(id));
        envelope.insert("method".to_owned(), Value::String(method.to_owned()));
        envelope.insert("params".to_owned(), Value::Object(params));
        Value::Object(envelope)
    }

    fn expect_mcp_payload(outcome: McpOutcome, context: &str) -> Value {
        let payload = match outcome {
            McpOutcome::Response { payload, .. } => Some(payload),
            McpOutcome::NoResponse => None,
        };
        payload.expect(context)
    }

    fn collect_registered_http_routes_from_source() -> BTreeSet<(String, String)> {
        let http_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("src")
            .join("http");
        let mut routes = BTreeSet::new();
        let entries = fs::read_dir(&http_dir).expect("read src/http directory");
        for entry in entries {
            let path = entry.expect("http dir entry").path();
            if path.extension().and_then(|ext| ext.to_str()) != Some("rs") {
                continue;
            }
            let source = fs::read_to_string(&path).expect("read http source");
            let prod = source.split("#[cfg(test)]").next().unwrap_or(&source);
            let mut cursor = prod;
            while let Some(pos) = cursor.find(".route(") {
                cursor = &cursor[pos + ".route(".len()..];
                let Some(quote_start) = cursor.find('"') else {
                    break;
                };
                let after_open = &cursor[quote_start + 1..];
                let Some(quote_end) = after_open.find('"') else {
                    break;
                };
                let route_path = &after_open[..quote_end];
                let remainder = &after_open[quote_end + 1..];
                let Some(comma_pos) = remainder.find(',') else {
                    continue;
                };
                let method_part = remainder[comma_pos + 1..].trim_start();
                let http_method = if method_part.starts_with("get(") {
                    "GET"
                } else if method_part.starts_with("post(") {
                    "POST"
                } else {
                    continue;
                };
                if route_path == "/" {
                    continue;
                }
                routes.insert((http_method.to_owned(), route_path.to_owned()));
            }
        }
        routes
    }

    fn materialize_probe_path(route_template: &str) -> String {
        route_template
            .replace("{bucket}", "md")
            .replace("{entity_id}", "0000000000")
            .replace("{plugin_id}", "missing-plugin")
            .replace("{*asset_path}", "ui/index.js")
            .replace("{*relative_path}", "sample.txt")
    }

    #[test]
    fn mcp_tools_list_and_executors_match_api_contract_opt_in_matrix() {
        let contract = load_api_contract().expect("load api-contract.json");
        let state = ServerState::new(RuntimeMode::LocalVault);

        let list_response = expect_mcp_payload(
            handle_mcp_value(&state, mcp_request(1, "tools/list", JsonMap::new())),
            "tools/list",
        );
        let tools = list_response["result"]["tools"]
            .as_array()
            .expect("tools/list must return tools array");

        let mut live_tools_by_name: BTreeMap<&str, &Value> = BTreeMap::new();
        for tool in tools {
            let name = tool["name"].as_str().expect("tool name string");
            assert!(
                live_tools_by_name.insert(name, tool).is_none(),
                "duplicate tool `{name}` in tools/list"
            );
        }

        let expected_mcp_commands: BTreeMap<&str, _> = contract
            .mcp_commands()
            .map(|command| {
                let tool_name = command
                    .transports
                    .mcp
                    .tool_name
                    .as_deref()
                    .expect("enabled MCP command must declare toolName");
                (tool_name, command)
            })
            .collect();

        let live_names: BTreeSet<&str> = live_tools_by_name.keys().copied().collect();
        let expected_names: BTreeSet<&str> = expected_mcp_commands.keys().copied().collect();
        assert_eq!(
            live_names, expected_names,
            "MCP tools/list drifted from api-contract.json mcp.enabled commands"
        );

        for (tool_name, command) in &expected_mcp_commands {
            let schema = live_tools_by_name[tool_name];
            let input_schema = &schema["inputSchema"];
            assert_eq!(
                schema["annotations"]["readOnlyHint"],
                json!(!command.mutating),
                "MCP readOnlyHint mismatch for `{tool_name}`"
            );
            assert_eq!(
                schema["annotations"]["openWorldHint"],
                json!(false),
                "MCP openWorldHint must remain false for `{tool_name}`"
            );

            if command.transports.mcp.zero_params {
                assert_eq!(
                    *input_schema,
                    json!({ "type": "object", "additionalProperties": false }),
                    "zero-param MCP tool `{tool_name}` must declare strict empty object schema"
                );
            }

            let live_required: BTreeSet<&str> = input_schema
                .get("required")
                .and_then(Value::as_array)
                .map_or_default(|items| items.iter().filter_map(Value::as_str).collect());
            let contract_required: BTreeSet<&str> = command
                .transports
                .mcp
                .required_args
                .iter()
                .map(String::as_str)
                .collect();
            assert_eq!(
                live_required, contract_required,
                "MCP inputSchema.required mismatch for `{tool_name}`"
            );

            let properties = input_schema.get("properties").and_then(Value::as_object);
            match command.occ_policy {
                OccPolicy::Required => {
                    assert!(
                        live_required.contains("expectedRevision"),
                        "OCC-required MCP tool `{tool_name}` must require expectedRevision"
                    );
                    assert_eq!(
                        properties
                            .and_then(|props| props.get("expectedRevision"))
                            .and_then(|prop| prop.get("type")),
                        Some(&json!("string")),
                        "OCC-required MCP tool `{tool_name}` must type expectedRevision as string"
                    );
                }
                OccPolicy::Optional => {
                    assert!(
                        !live_required.contains("expectedRevision"),
                        "OCC-optional MCP tool `{tool_name}` must not require expectedRevision"
                    );
                    assert!(
                        properties
                            .and_then(|props| props.get("expectedRevision"))
                            .is_some(),
                        "OCC-optional MCP tool `{tool_name}` must declare expectedRevision property"
                    );
                }
                OccPolicy::None => {
                    assert!(
                        properties
                            .and_then(|props| props.get("expectedRevision"))
                            .is_none(),
                        "non-OCC MCP tool `{tool_name}` must not declare expectedRevision"
                    );
                }
            }

            let mut call_params = JsonMap::new();
            call_params.insert("name".to_owned(), json!(tool_name));
            call_params.insert("arguments".to_owned(), json!({}));
            let call_response = expect_mcp_payload(
                handle_mcp_value(&state, mcp_request(2, "tools/call", call_params)),
                tool_name,
            );
            assert!(
                call_response.get("error").is_none(),
                "contract-enabled MCP tool `{tool_name}` must dispatch to an executor, got error: {call_response}"
            );
        }

        for command in contract
            .commands
            .iter()
            .filter(|command| !command.transports.mcp.enabled)
        {
            let mut call_params = JsonMap::new();
            call_params.insert("name".to_owned(), json!(command.id));
            call_params.insert("arguments".to_owned(), json!({}));
            let call_response = expect_mcp_payload(
                handle_mcp_value(&state, mcp_request(3, "tools/call", call_params)),
                &command.id,
            );
            assert_eq!(
                call_response["error"]["code"],
                json!(-32602),
                "non-opted-in command `{}` must NOT be callable as an MCP tool",
                command.id
            );
        }
    }

    #[tokio::test]
    async fn http_router_matches_api_contract_without_undocumented_routes() {
        let contract = load_api_contract().expect("load api-contract.json");
        let source_routes = collect_registered_http_routes_from_source();

        let mut contract_routes: BTreeSet<(String, String)> = BTreeSet::new();
        for command in contract.http_commands() {
            let method = command
                .transports
                .http
                .method
                .clone()
                .expect("enabled HTTP command must declare method");
            let path = command
                .transports
                .http
                .path
                .clone()
                .expect("enabled HTTP command must declare path");
            contract_routes.insert((method, path));
        }
        for endpoint in &contract.auxiliary_endpoints {
            contract_routes.insert((endpoint.http_method.clone(), endpoint.http_path.clone()));
        }

        assert_eq!(
            source_routes, contract_routes,
            "axum HTTP routes in crates/stratomicon-server/src/http/ drifted from api-contract.json"
        );

        let state = ServerState::new(RuntimeMode::LocalVault);
        let router = build_router(state);
        for (method_str, path_template) in &contract_routes {
            if path_template == "/api/events" {
                continue;
            }
            let probe_path = materialize_probe_path(path_template);
            let method = if method_str == "GET" {
                Method::GET
            } else {
                Method::POST
            };
            let mut builder = Request::builder()
                .method(method)
                .uri(&probe_path)
                .header(header::HOST, "127.0.0.1:3847");
            let body = if method_str == "POST" {
                builder = builder.header(header::CONTENT_TYPE, "application/json");
                Body::from("{}")
            } else {
                Body::empty()
            };
            let response = router
                .clone()
                .oneshot(builder.body(body).expect("build probe request"))
                .await
                .expect("router oneshot");
            assert_ne!(
                response.status(),
                StatusCode::METHOD_NOT_ALLOWED,
                "live axum route `{method_str} {path_template}` returned 405 Method Not Allowed"
            );
            if path_template != "/api/plugins/{plugin_id}/assets/{*asset_path}" {
                assert_ne!(
                    response.status(),
                    StatusCode::NOT_FOUND,
                    "live axum route `{method_str} {path_template}` returned unexpected 404 Not Found"
                );
            }
        }
    }

    #[test]
    fn server_error_codes_and_http_statuses_match_api_contract() {
        let contract = load_api_contract().expect("load api-contract.json");
        let status_by_code: BTreeMap<&str, Option<u16>> = contract
            .error_codes
            .iter()
            .map(|entry| (entry.code.as_str(), entry.http_status))
            .collect();

        let server_errors = [
            ServerError::AuthRequired,
            ServerError::BadRequest {
                code: "invalid_tool_arguments",
                message: "Invalid tool arguments.",
            },
            ServerError::BadRequest {
                code: "server_control_unavailable",
                message: "Server control unavailable.",
            },
            ServerError::ExternalOpenUnsupported,
            ServerError::ForbiddenHost,
            ServerError::ForbiddenOrigin,
            ServerError::InvalidJsonPayload,
            ServerError::InvalidPathSegment,
            ServerError::Io(IoError::other("io")),
            ServerError::NotAcceptable,
            ServerError::PayloadTooLarge,
            ServerError::RequestTimeout,
            ServerError::SseConnectionLimitExceeded,
            ServerError::StateUnavailable,
            ServerError::StaticAssetNotFound,
            ServerError::UnsupportedMediaType,
            ServerError::VaultExclusionsLockedByApp,
            ServerError::VaultSwitchLockedByApp,
        ];

        for error in server_errors {
            let code = error.code();
            let expected_status = status_by_code
                .get(code)
                .copied()
                .expect("ServerError code must exist in api-contract.json");
            assert_eq!(
                expected_status,
                Some(error.status_code().as_u16()),
                "HTTP status mismatch in api-contract.json for ServerError `{code}`"
            );
        }
    }

    #[test]
    fn plugin_secret_commands_are_strictly_excluded_from_http_and_mcp() {
        let contract = load_api_contract().expect("load api-contract.json");
        let secret_command_ids = [
            "plugin_delete_secret",
            "plugin_get_secret",
            "plugin_has_secret",
            "plugin_secret_storage_status",
            "plugin_set_secret",
        ];

        for command_id in secret_command_ids {
            let command = contract
                .find_command(command_id)
                .expect("plugin secret command must exist in api-contract.json");
            assert!(
                command.transports.tauri.enabled,
                "`{command_id}` must remain enabled over Tauri IPC"
            );
            assert!(
                !command.transports.http.enabled,
                "`{command_id}` must NEVER be exposed over HTTP"
            );
            assert!(
                !command.transports.mcp.enabled,
                "`{command_id}` must NEVER be exposed over MCP"
            );
        }

        let registered_routes = collect_registered_http_routes_from_source();
        for (method, path) in &registered_routes {
            assert!(
                !path.contains("secret"),
                "unexpected HTTP route exposing secret endpoint: {method} {path}"
            );
        }

        let state = ServerState::new(RuntimeMode::LocalVault);
        let list_response = expect_mcp_payload(
            handle_mcp_value(&state, mcp_request(77, "tools/list", JsonMap::new())),
            "tools/list",
        );
        let tools = list_response["result"]["tools"]
            .as_array()
            .expect("tools/list must return tools array");
        for tool in tools {
            let name = tool["name"].as_str().unwrap_or_default();
            assert!(
                !name.contains("secret"),
                "unexpected MCP tool exposing secret storage: {name}"
            );
        }
    }
}
