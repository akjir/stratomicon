// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Integration tests for Stratomicon's Model Context Protocol (MCP) server over
//! Streamable HTTP (`/mcp`) and stdio transports.

#![forbid(unsafe_code)]

#[cfg(test)]
mod tests {
    use std::fs;
    use std::path::PathBuf;
    use std::time::{SystemTime, UNIX_EPOCH};

    use axum::body::Body;
    use axum::http::{header, HeaderMap, Method, Request, StatusCode};
    use axum::Router;
    use http_body_util::BodyExt;
    use serde_json::{json, Value};
    use stratomicon_core::RuntimeMode;
    use stratomicon_server::{
        build_router, handle_mcp_raw_message, run_stdio_loop, McpOutcome, ServerState,
        MAX_MCP_BATCH_SIZE, MAX_MCP_MESSAGE_BYTES, MCP_PROTOCOL_VERSION,
    };
    use tokio::io::BufReader;
    use tower::ServiceExt;

    fn unique_temp_vault(label: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_or(0, |duration| duration.as_nanos());
        std::env::temp_dir().join(format!(
            "stratomicon-server-mcp-{label}-{}-{nanos}",
            std::process::id()
        ))
    }

    fn core_plugins_dir() -> PathBuf {
        PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("..")
            .join("..")
            .join("plugins")
            .join("core")
    }

    fn expect_mcp_response(outcome: McpOutcome, context: &str) -> Value {
        let payload = match outcome {
            McpOutcome::Response { payload, .. } => Some(payload),
            McpOutcome::NoResponse => None,
        };
        payload.expect(context)
    }

    async fn post_mcp(
        router: &Router,
        payload: &Value,
        headers: &[(&str, &str)],
    ) -> (StatusCode, HeaderMap, Value) {
        let mut builder = Request::builder()
            .method(Method::POST)
            .uri("/mcp")
            .header(header::CONTENT_TYPE, "application/json")
            .header(header::ACCEPT, "application/json");
        for &(name, value) in headers {
            builder = builder.header(name, value);
        }
        let request = builder
            .body(Body::from(payload.to_string()))
            .expect("MCP request must build");
        let response = router
            .clone()
            .oneshot(request)
            .await
            .expect("router oneshot must not error");
        let status = response.status();
        let response_headers = response.headers().clone();
        let bytes = response
            .into_body()
            .collect()
            .await
            .expect("body must collect")
            .to_bytes();
        let body: Value = if bytes.is_empty() {
            Value::Null
        } else {
            serde_json::from_slice(&bytes).expect("MCP response must be valid JSON")
        };
        (status, response_headers, body)
    }

    async fn initialize_http_session(router: &Router) -> String {
        let (init_status, init_headers, init_body) = post_mcp(
            router,
            &json!({
                "jsonrpc": "2.0",
                "id": 1,
                "method": "initialize",
                "params": {
                    "protocolVersion": MCP_PROTOCOL_VERSION,
                    "capabilities": {},
                    "clientInfo": { "name": "test-client", "version": "1.0.0" }
                }
            }),
            &[("origin", "http://127.0.0.1:3847")],
        )
        .await;
        assert_eq!(init_status, StatusCode::OK);
        assert_eq!(
            init_body["result"]["protocolVersion"],
            json!(MCP_PROTOCOL_VERSION)
        );
        assert_eq!(
            init_body["result"]["serverInfo"]["name"],
            json!("stratomicon-server")
        );
        init_headers
            .get("mcp-session-id")
            .and_then(|value| value.to_str().ok())
            .expect("initialize must return Mcp-Session-Id header")
            .to_owned()
    }

    #[tokio::test]
    async fn mcp_streamable_http_handles_session_lifecycle_and_security_guards() {
        let state = ServerState::new(RuntimeMode::LocalVault);
        let router = build_router(state);

        let get_resp = router
            .clone()
            .oneshot(
                Request::builder()
                    .method(Method::GET)
                    .uri("/mcp")
                    .body(Body::empty())
                    .expect("GET request"),
            )
            .await
            .expect("GET /mcp must respond");
        assert_eq!(get_resp.status(), StatusCode::METHOD_NOT_ALLOWED);

        let (evil_status, _, _) = post_mcp(
            &router,
            &json!({ "jsonrpc": "2.0", "id": 1, "method": "ping" }),
            &[("origin", "https://evil.example.com")],
        )
        .await;
        assert_eq!(evil_status, StatusCode::FORBIDDEN);

        let session_id = initialize_http_session(&router).await;

        let (notif_status, _, notif_body) = post_mcp(
            &router,
            &json!({ "jsonrpc": "2.0", "method": "notifications/initialized" }),
            &[("mcp-session-id", &session_id)],
        )
        .await;
        assert_eq!(notif_status, StatusCode::ACCEPTED);
        assert_eq!(notif_body, Value::Null);

        let (tools_status, _, tools_body) = post_mcp(
            &router,
            &json!({ "jsonrpc": "2.0", "id": 2, "method": "tools/list" }),
            &[("mcp-session-id", &session_id)],
        )
        .await;
        assert_eq!(tools_status, StatusCode::OK);
        let tool_names: Vec<&str> = tools_body["result"]["tools"]
            .as_array()
            .expect("tools array")
            .iter()
            .filter_map(|tool| tool["name"].as_str())
            .collect();
        assert!(tool_names.contains(&"open_vault"));
        assert!(tool_names.contains(&"create_entity"));
        assert!(tool_names.contains(&"get_active_schema"));
        assert!(tool_names.contains(&"move_vault_file"));
        assert!(tool_names.contains(&"rename_folder"));
        assert!(tool_names.contains(&"invoke_plugin_command"));
        assert!(
            !tool_names.contains(&"set_plugin_wasm_approval")
                && !tool_names.contains(&"set_global_wasm_enabled")
                && !tool_names.contains(&"reveal_file_in_explorer")
                && !tool_names.contains(&"plugin_move_vault_file")
                && !tool_names.contains(&"plugin_rename_folder"),
            "privileged trust toggles and desktop explorer commands must not be exposed to MCP agents"
        );

        let delete_resp = router
            .clone()
            .oneshot(
                Request::builder()
                    .method(Method::DELETE)
                    .uri("/mcp")
                    .header("mcp-session-id", &session_id)
                    .body(Body::empty())
                    .expect("DELETE request"),
            )
            .await
            .expect("DELETE /mcp must respond");
        assert_eq!(delete_resp.status(), StatusCode::NO_CONTENT);

        let (stale_status, _, _) = post_mcp(
            &router,
            &json!({ "jsonrpc": "2.0", "id": 13, "method": "ping" }),
            &[("mcp-session-id", &session_id)],
        )
        .await;
        assert_eq!(stale_status, StatusCode::NOT_FOUND);
    }

    #[tokio::test]
    async fn mcp_streamable_http_executes_tools_resources_and_prompts_end_to_end() {
        let temp_vault = unique_temp_vault("tools-resources-prompts");
        let vault_str = temp_vault.to_str().expect("utf8 path");
        let state = ServerState::new(RuntimeMode::LocalVault);
        state
            .configure_core_plugins_dir(&core_plugins_dir())
            .expect("core plugins must load");
        let router = build_router(state);
        let session_id = initialize_http_session(&router).await;

        let (err_tool_status, _, err_tool_body) = post_mcp(
            &router,
            &json!({
                "jsonrpc": "2.0",
                "id": 3,
                "method": "tools/call",
                "params": { "name": "get_entity", "arguments": { "entityId": "4wElC0mE1a" } }
            }),
            &[("mcp-session-id", &session_id)],
        )
        .await;
        assert_eq!(err_tool_status, StatusCode::OK);
        assert_eq!(err_tool_body["result"]["isError"], json!(true));
        assert_eq!(
            err_tool_body["result"]["structuredContent"]["code"],
            json!("vault_not_open")
        );

        let (open_status, _, open_body) = post_mcp(
            &router,
            &json!({
                "jsonrpc": "2.0",
                "id": 4,
                "method": "tools/call",
                "params": { "name": "open_vault", "arguments": { "rawPath": vault_str, "seedIfEmpty": true } }
            }),
            &[("mcp-session-id", &session_id)],
        )
        .await;
        assert_eq!(open_status, StatusCode::OK);
        assert_eq!(open_body["result"]["isError"], json!(false));

        let (create_status, _, create_body) = post_mcp(
            &router,
            &json!({
                "jsonrpc": "2.0",
                "id": 5,
                "method": "tools/call",
                "params": {
                    "name": "create_entity",
                    "arguments": {
                        "directive": "document",
                        "relativePath": "notes/MCP Note.nom",
                        "title": "MCP Note",
                        "fields": [
                            { "name": "doc_spec", "arguments": [{ "kind": "bare", "value": "0.1.0" }] },
                            { "name": "template", "arguments": [{ "kind": "bare", "value": "8tPlT4sK1b" }] }
                        ],
                        "blocks": []
                    }
                }
            }),
            &[("mcp-session-id", &session_id)],
        )
        .await;
        assert_eq!(create_status, StatusCode::OK);
        assert_eq!(
            create_body["result"]["structuredContent"]["title"],
            json!("MCP Note")
        );
        let created_id = create_body["result"]["structuredContent"]["file"]["entity"]["id"]
            .as_str()
            .expect("created entity ID")
            .to_owned();

        let (move_status, _, move_body) = post_mcp(
            &router,
            &json!({
                "jsonrpc": "2.0",
                "id": 6,
                "method": "tools/call",
                "params": {
                    "name": "move_entity",
                    "arguments": { "entityId": created_id, "newRelativePath": "archive/MCP Renamed.nom" }
                }
            }),
            &[("mcp-session-id", &session_id)],
        )
        .await;
        assert_eq!(move_status, StatusCode::OK);
        assert_eq!(
            move_body["result"]["structuredContent"]["relativePath"],
            json!("archive/MCP Renamed.nom")
        );
        assert_eq!(
            move_body["result"]["structuredContent"]["title"],
            json!("MCP Renamed")
        );

        verify_mcp_resources_and_prompts(&router, &session_id, &created_id).await;
        let _ = fs::remove_dir_all(&temp_vault);
    }

    async fn verify_mcp_resources_and_prompts(router: &Router, session_id: &str, created_id: &str) {
        let (res_list_status, _, res_list_body) = post_mcp(
            router,
            &json!({ "jsonrpc": "2.0", "id": 7, "method": "resources/list" }),
            &[("mcp-session-id", session_id)],
        )
        .await;
        assert_eq!(res_list_status, StatusCode::OK);
        assert!(res_list_body["result"]["resources"]
            .as_array()
            .expect("resources array")
            .iter()
            .any(|entry| entry["uri"] == "stratomicon://schema"));
        assert!(res_list_body["result"]["resources"]
            .as_array()
            .expect("resources array")
            .iter()
            .any(|entry| entry["uri"] == format!("stratomicon://entities/{created_id}")));

        let (tpl_status, _, tpl_body) = post_mcp(
            router,
            &json!({ "jsonrpc": "2.0", "id": 8, "method": "resources/templates/list" }),
            &[("mcp-session-id", session_id)],
        )
        .await;
        assert_eq!(tpl_status, StatusCode::OK);
        assert!(!tpl_body["result"]["resourceTemplates"]
            .as_array()
            .expect("resourceTemplates")
            .is_empty());

        let (read_raw_status, _, read_raw_body) = post_mcp(
            router,
            &json!({
                "jsonrpc": "2.0",
                "id": 9,
                "method": "resources/read",
                "params": { "uri": format!("stratomicon://entities/{created_id}") }
            }),
            &[("mcp-session-id", session_id)],
        )
        .await;
        assert_eq!(read_raw_status, StatusCode::OK);
        assert!(read_raw_body["result"]["contents"][0]["text"]
            .as_str()
            .expect("raw .nom text")
            .contains(created_id));

        let (read_detail_status, _, read_detail_body) = post_mcp(
            router,
            &json!({
                "jsonrpc": "2.0",
                "id": 10,
                "method": "resources/read",
                "params": { "uri": format!("stratomicon://entities/{created_id}/detail") }
            }),
            &[("mcp-session-id", session_id)],
        )
        .await;
        assert_eq!(read_detail_status, StatusCode::OK);
        let detail_json: Value = serde_json::from_str(
            read_detail_body["result"]["contents"][0]["text"]
                .as_str()
                .expect("detail JSON text"),
        )
        .expect("detail must be JSON");
        assert_eq!(
            detail_json["relativePath"],
            json!("archive/MCP Renamed.nom")
        );
        assert_eq!(detail_json["title"], json!("MCP Renamed"));
        verify_mcp_prompts(router, session_id, created_id).await;
    }

    async fn verify_mcp_prompts(router: &Router, session_id: &str, created_id: &str) {
        let (prompts_status, _, prompts_body) = post_mcp(
            router,
            &json!({ "jsonrpc": "2.0", "id": 11, "method": "prompts/list" }),
            &[("mcp-session-id", session_id)],
        )
        .await;
        assert_eq!(prompts_status, StatusCode::OK);
        assert!(prompts_body["result"]["prompts"]
            .as_array()
            .expect("prompts")
            .iter()
            .any(|entry| entry["name"] == "summarize_entity"));

        let (prompt_get_status, _, prompt_get_body) = post_mcp(
            router,
            &json!({
                "jsonrpc": "2.0",
                "id": 12,
                "method": "prompts/get",
                "params": {
                    "name": "summarize_entity",
                    "arguments": { "entity_id": created_id }
                }
            }),
            &[("mcp-session-id", session_id)],
        )
        .await;
        assert_eq!(prompt_get_status, StatusCode::OK);
        assert!(prompt_get_body["result"]["messages"][0]["content"]["text"]
            .as_str()
            .expect("prompt text")
            .contains("archive/MCP Renamed.nom"));

        let (draft_status, _, draft_body) = post_mcp(
            router,
            &json!({
                "jsonrpc": "2.0",
                "id": 13,
                "method": "prompts/get",
                "params": {
                    "name": "draft_nom_entity",
                    "arguments": { "title": "Clean syntax note" }
                }
            }),
            &[("mcp-session-id", session_id)],
        )
        .await;
        assert_eq!(draft_status, StatusCode::OK);
        let draft_text = draft_body["result"]["messages"][0]["content"]["text"]
            .as_str()
            .expect("draft prompt text");
        assert!(
            !draft_text.contains(';'),
            "draft_nom_entity prompt must not instruct semicolons: {draft_text}"
        );
        assert!(
            !draft_text.contains("title \"...\""),
            "draft_nom_entity prompt must not instruct a title directive: {draft_text}"
        );
    }

    #[test]
    fn mcp_dispatcher_enforces_jsonrpc_bounds_batch_limits_and_error_codes() {
        let state = ServerState::new(RuntimeMode::LocalVault);

        let parse_err = expect_mcp_response(
            handle_mcp_raw_message(&state, b"{not valid json"),
            "malformed JSON must return JSON-RPC parse error",
        );
        assert_eq!(parse_err["error"]["code"], json!(-32700));

        let oversized = vec![b' '; MAX_MCP_MESSAGE_BYTES + 1];
        let oversized_err = expect_mcp_response(
            handle_mcp_raw_message(&state, &oversized),
            "oversized message must return Invalid Request",
        );
        assert_eq!(oversized_err["error"]["code"], json!(-32600));

        let batch_n: Vec<Value> = (0..MAX_MCP_BATCH_SIZE)
            .map(|index| json!({ "jsonrpc": "2.0", "id": index, "method": "ping" }))
            .collect();
        let batch_ok = expect_mcp_response(
            handle_mcp_raw_message(&state, Value::Array(batch_n).to_string().as_bytes()),
            "valid batch of N pings must respond",
        );
        assert_eq!(
            batch_ok.as_array().expect("batch array").len(),
            MAX_MCP_BATCH_SIZE
        );

        let batch_over: Vec<Value> = (0..=MAX_MCP_BATCH_SIZE)
            .map(|index| json!({ "jsonrpc": "2.0", "id": index, "method": "ping" }))
            .collect();
        let batch_err = expect_mcp_response(
            handle_mcp_raw_message(&state, Value::Array(batch_over).to_string().as_bytes()),
            "oversized batch must return Invalid Request",
        );
        assert_eq!(batch_err["error"]["code"], json!(-32600));

        let unknown_err = expect_mcp_response(
            handle_mcp_raw_message(
                &state,
                br#"{"jsonrpc":"2.0","id":"u1","method":"unknown/method"}"#,
            ),
            "unknown method must return -32601",
        );
        assert_eq!(unknown_err["id"], json!("u1"));
        assert_eq!(unknown_err["error"]["code"], json!(-32601));
    }

    #[tokio::test]
    async fn mcp_stdio_loop_processes_framed_requests_notifications_and_errors_cleanly() {
        let state = ServerState::new(RuntimeMode::LocalVault);
        let input = concat!(
            "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"initialize\",\"params\":{\"protocolVersion\":\"2024-11-05\"}}\n",
            "{\"jsonrpc\":\"2.0\",\"method\":\"notifications/initialized\"}\n",
            "{\"jsonrpc\":\"2.0\",\"id\":2,\"method\":\"ping\"}\n",
            "not-json\n",
            "\n",
            "{\"jsonrpc\":\"2.0\",\"id\":3,\"method\":\"tools/call\",\"params\":{\"name\":\"get_runtime_status\",\"arguments\":{}}}\n"
        );

        let reader = BufReader::new(input.as_bytes());
        let mut output = Vec::new();
        run_stdio_loop(&state, reader, &mut output)
            .await
            .expect("stdio loop must complete cleanly");

        let text = String::from_utf8(output).expect("stdio output must be UTF-8");
        let lines: Vec<&str> = text.lines().collect();
        assert_eq!(
            lines.len(),
            4,
            "4 requests/errors must yield 4 newline-delimited responses (notification skipped): {lines:?}"
        );

        let r1: Value = serde_json::from_str(lines[0]).expect("line 1 JSON");
        assert_eq!(r1["id"], json!(1));
        assert_eq!(r1["result"]["protocolVersion"], json!("2024-11-05"));

        let r2: Value = serde_json::from_str(lines[1]).expect("line 2 JSON");
        assert_eq!(r2["id"], json!(2));
        assert_eq!(r2["result"], json!({}));

        let r3: Value = serde_json::from_str(lines[2]).expect("line 3 JSON");
        assert_eq!(r3["error"]["code"], json!(-32700));

        let r4: Value = serde_json::from_str(lines[3]).expect("line 4 JSON");
        assert_eq!(r4["id"], json!(3));
        assert_eq!(r4["result"]["isError"], json!(false));
        assert_eq!(
            r4["result"]["structuredContent"]["applicationName"],
            json!("Stratomicon")
        );
    }

    #[tokio::test]
    async fn mcp_move_vault_file_moves_non_nom_file_cleanly() {
        let temp_vault = unique_temp_vault("move-vault-file-mcp");
        fs::create_dir_all(temp_vault.join("docs")).expect("docs dir");
        fs::create_dir_all(temp_vault.join("archive")).expect("archive dir");
        fs::write(temp_vault.join("docs").join("notes.txt"), "mcp payload").expect("seed file");

        let state = ServerState::new(RuntimeMode::LocalVault);
        let router = build_router(state);
        let session_id = initialize_http_session(&router).await;
        let vault_str = temp_vault.to_str().expect("utf8 path");

        let (open_status, _, open_body) = post_mcp(
            &router,
            &json!({
                "jsonrpc": "2.0",
                "id": 10,
                "method": "tools/call",
                "params": {
                    "name": "open_vault",
                    "arguments": { "rawPath": vault_str, "seedIfEmpty": false }
                }
            }),
            &[("mcp-session-id", &session_id)],
        )
        .await;
        assert_eq!(open_status, StatusCode::OK);
        assert_eq!(open_body["result"]["isError"], json!(false));

        let (move_status, _, move_body) = post_mcp(
            &router,
            &json!({
                "jsonrpc": "2.0",
                "id": 11,
                "method": "tools/call",
                "params": {
                    "name": "move_vault_file",
                    "arguments": {
                        "oldRelativePath": "docs/notes.txt",
                        "newRelativePath": "archive/renamed.txt"
                    }
                }
            }),
            &[("mcp-session-id", &session_id)],
        )
        .await;
        assert_eq!(move_status, StatusCode::OK);
        assert_eq!(move_body["result"]["isError"], json!(false));
        assert_eq!(
            move_body["result"]["structuredContent"]["newRelativePath"],
            json!("archive/renamed.txt")
        );
        assert!(temp_vault.join("archive").join("renamed.txt").is_file());
        assert!(!temp_vault.join("docs").join("notes.txt").exists());

        let _ = fs::remove_dir_all(&temp_vault);
    }

    #[tokio::test]
    async fn mcp_rename_folder_renames_folder_and_reports_file_and_folder_collisions() {
        let temp_vault = unique_temp_vault("rename-folder-mcp");
        fs::create_dir_all(temp_vault.join("docs")).expect("docs dir");
        fs::create_dir_all(temp_vault.join("archive")).expect("archive dir");
        fs::write(temp_vault.join("README"), "readme").expect("seed README");
        fs::write(temp_vault.join("docs").join("notes.txt"), "mcp payload").expect("seed file");

        let state = ServerState::new(RuntimeMode::LocalVault);
        let router = build_router(state);
        let session_id = initialize_http_session(&router).await;
        let vault_str = temp_vault.to_str().expect("utf8 path");

        let (open_status, _, open_body) = post_mcp(
            &router,
            &json!({
                "jsonrpc": "2.0",
                "id": 20,
                "method": "tools/call",
                "params": {
                    "name": "open_vault",
                    "arguments": { "rawPath": vault_str, "seedIfEmpty": false }
                }
            }),
            &[("mcp-session-id", &session_id)],
        )
        .await;
        assert_eq!(open_status, StatusCode::OK);
        assert_eq!(open_body["result"]["isError"], json!(false));

        let (rename_status, _, rename_body) = post_mcp(
            &router,
            &json!({
                "jsonrpc": "2.0",
                "id": 21,
                "method": "tools/call",
                "params": {
                    "name": "rename_folder",
                    "arguments": {
                        "oldRelativePath": "docs",
                        "newName": "guides"
                    }
                }
            }),
            &[("mcp-session-id", &session_id)],
        )
        .await;
        assert_eq!(rename_status, StatusCode::OK);
        assert_eq!(rename_body["result"]["isError"], json!(false));
        assert_eq!(
            rename_body["result"]["structuredContent"]["newRelativePath"],
            json!("guides")
        );
        assert!(temp_vault.join("guides").join("notes.txt").is_file());
        assert!(!temp_vault.join("docs").exists());

        let (folder_err_status, _, folder_err_body) = post_mcp(
            &router,
            &json!({
                "jsonrpc": "2.0",
                "id": 22,
                "method": "tools/call",
                "params": {
                    "name": "rename_folder",
                    "arguments": {
                        "oldRelativePath": "guides",
                        "newName": "archive"
                    }
                }
            }),
            &[("mcp-session-id", &session_id)],
        )
        .await;
        assert_eq!(folder_err_status, StatusCode::OK);
        assert_eq!(folder_err_body["result"]["isError"], json!(true));
        assert_eq!(
            folder_err_body["result"]["structuredContent"]["code"],
            json!("folder_already_exists")
        );

        let (file_err_status, _, file_err_body) = post_mcp(
            &router,
            &json!({
                "jsonrpc": "2.0",
                "id": 23,
                "method": "tools/call",
                "params": {
                    "name": "rename_folder",
                    "arguments": {
                        "oldRelativePath": "guides",
                        "newName": "README"
                    }
                }
            }),
            &[("mcp-session-id", &session_id)],
        )
        .await;
        assert_eq!(file_err_status, StatusCode::OK);
        assert_eq!(file_err_body["result"]["isError"], json!(true));
        assert_eq!(
            file_err_body["result"]["structuredContent"]["code"],
            json!("target_path_is_file")
        );

        let _ = fs::remove_dir_all(&temp_vault);
    }

    #[tokio::test]
    async fn mcp_clamps_list_entities_limit_rejects_encoded_slashes_and_uses_explicit_directive() {
        let temp_vault = unique_temp_vault("bounds-and-errors");
        let vault_str = temp_vault.to_str().expect("utf8 path");
        let state = ServerState::new(RuntimeMode::LocalVault);
        state
            .configure_core_plugins_dir(&core_plugins_dir())
            .expect("core plugins");
        state
            .open_vault(Some(vault_str), true)
            .expect("vault must open");
        let router = build_router(state);
        let session_id = initialize_http_session(&router).await;

        let (zero_status, _, zero_body) = post_mcp(
            &router,
            &json!({
                "jsonrpc": "2.0",
                "id": 30,
                "method": "tools/call",
                "params": { "name": "list_entities", "arguments": { "limit": 0 } }
            }),
            &[("mcp-session-id", &session_id)],
        )
        .await;
        assert_eq!(zero_status, StatusCode::OK);
        assert_eq!(zero_body["result"]["isError"], json!(false));
        assert_eq!(
            zero_body["result"]["structuredContent"]["entities"]
                .as_array()
                .expect("entities array")
                .len(),
            1,
            "limit 0 must clamp to minimum 1"
        );

        let (huge_status, _, huge_body) = post_mcp(
            &router,
            &json!({
                "jsonrpc": "2.0",
                "id": 31,
                "method": "tools/call",
                "params": { "name": "list_entities", "arguments": { "limit": 99_999 } }
            }),
            &[("mcp-session-id", &session_id)],
        )
        .await;
        assert_eq!(huge_status, StatusCode::OK);
        assert_eq!(huge_body["result"]["isError"], json!(false));

        let (slash_status, _, slash_body) = post_mcp(
            &router,
            &json!({
                "jsonrpc": "2.0",
                "id": 32,
                "method": "resources/read",
                "params": { "uri": "stratomicon://entities/abc%2Fdef" }
            }),
            &[("mcp-session-id", &session_id)],
        )
        .await;
        assert_eq!(slash_status, StatusCode::OK);
        assert_eq!(slash_body["error"]["code"], json!(-32602));

        let (prompt_status, _, prompt_body) = post_mcp(
            &router,
            &json!({
                "jsonrpc": "2.0",
                "id": 33,
                "method": "prompts/get",
                "params": {
                    "name": "draft_nom_entity",
                    "arguments": { "title": "Explicit Directive", "directive": "custom_card" }
                }
            }),
            &[("mcp-session-id", &session_id)],
        )
        .await;
        assert_eq!(prompt_status, StatusCode::OK);
        assert!(prompt_body["result"]["messages"][0]["content"]["text"]
            .as_str()
            .expect("prompt text")
            .contains("`custom_card`"));

        let _ = fs::remove_dir_all(&temp_vault);
    }

    #[test]
    fn mcp_resource_read_preserves_internal_error_on_poisoned_core_state() {
        let poisoned_core = std::sync::Arc::new(std::sync::Mutex::new(
            stratomicon_core::CoreApi::new(RuntimeMode::LocalVault),
        ));
        let poisoned_state = ServerState::from_shared_core(std::sync::Arc::clone(&poisoned_core));
        let poison_handle = std::thread::spawn(move || {
            let guard = poisoned_core.lock().expect("lock before poison");
            assert!(
                guard.get_runtime_status().vault_path.is_some(),
                "intentional failure to poison core mutex"
            );
        });
        assert!(poison_handle.join().is_err());

        let poisoned_reply = expect_mcp_response(
            handle_mcp_raw_message(
                &poisoned_state,
                br#"{"jsonrpc":"2.0","id":34,"method":"resources/read","params":{"uri":"stratomicon://runtime/status"}}"#,
            ),
            "poisoned resource read must respond",
        );
        assert_eq!(
            poisoned_reply["error"]["code"],
            json!(-32603),
            "internal state unavailability must preserve JSONRPC_INTERNAL_ERROR (-32603)"
        );
    }
}
