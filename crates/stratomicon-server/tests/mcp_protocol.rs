// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Integration tests for Stratomicon's stateless Model Context Protocol (MCP) `2026-07-28` server
//! over Streamable HTTP (`POST /mcp`) and `stdio` transports.

#![forbid(unsafe_code)]

#[cfg(test)]
mod tests {
    use std::fs;
    use std::path::PathBuf;
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::time::{SystemTime, UNIX_EPOCH};

    use axum::body::Body;
    use axum::http::{header, HeaderMap, Method, Request, StatusCode};
    use axum::Router;
    use http_body_util::BodyExt;
    use serde_json::{json, Map as JsonMap, Value};
    use stratomicon_core::RuntimeMode;
    use stratomicon_server::{
        build_router, handle_mcp_raw_message, run_stdio_loop, McpOutcome, ServerState,
        MAX_MCP_MESSAGE_BYTES, MCP_PROTOCOL_VERSION,
    };
    use tokio::io::BufReader;
    use tower::ServiceExt;

    static TEST_VAULT_SEQUENCE: AtomicU64 = AtomicU64::new(0);

    fn unique_temp_vault(label: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_or(0, |duration| duration.as_nanos());
        let sequence = TEST_VAULT_SEQUENCE.fetch_add(1, Ordering::Relaxed);
        std::env::temp_dir().join(format!(
            "stratomicon-server-mcp-{label}-{}-{nanos}-{sequence}",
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

    fn default_meta() -> Value {
        json!({
            "io.modelcontextprotocol/protocolVersion": MCP_PROTOCOL_VERSION,
            "io.modelcontextprotocol/clientCapabilities": {},
            "io.modelcontextprotocol/clientInfo": {
                "name": "stratomicon-test-client",
                "version": "1.0.0"
            }
        })
    }

    fn mcp_request(id: Value, method: &str, mut params: JsonMap<String, Value>) -> Value {
        params.insert("_meta".to_owned(), default_meta());
        let mut envelope = JsonMap::with_capacity(4);
        envelope.insert("jsonrpc".to_owned(), Value::String("2.0".to_owned()));
        envelope.insert("id".to_owned(), id);
        envelope.insert("method".to_owned(), Value::String(method.to_owned()));
        envelope.insert("params".to_owned(), Value::Object(params));
        Value::Object(envelope)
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
        method: &str,
        mcp_name: Option<&str>,
        extra_headers: &[(&str, &str)],
    ) -> (StatusCode, HeaderMap, Value) {
        let mut builder = Request::builder()
            .method(Method::POST)
            .uri("/mcp")
            .header(header::CONTENT_TYPE, "application/json")
            .header(header::ACCEPT, "application/json, text/event-stream")
            .header("mcp-protocol-version", MCP_PROTOCOL_VERSION)
            .header("mcp-method", method);
        if let Some(name) = mcp_name {
            builder = builder.header("mcp-name", name);
        }
        for &(name, value) in extra_headers {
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

    async fn assert_unsupported_mcp_methods_return_405(router: &Router) {
        for forbidden_method in [Method::GET, Method::DELETE, Method::PUT, Method::PATCH] {
            let response = router
                .clone()
                .oneshot(
                    Request::builder()
                        .method(forbidden_method.clone())
                        .uri("/mcp")
                        .body(Body::empty())
                        .expect("request"),
                )
                .await
                .expect("/mcp must respond");
            assert_eq!(
                response.status(),
                StatusCode::METHOD_NOT_ALLOWED,
                "expected 405 for {forbidden_method} /mcp"
            );
            assert_eq!(
                response
                    .headers()
                    .get(header::ALLOW)
                    .and_then(|value| value.to_str().ok()),
                Some("POST"),
                "405 response on /mcp must advertise Allow: POST"
            );
        }
    }

    #[tokio::test]
    async fn mcp_streamable_http_enforces_stateless_discovery_methods_and_security_guards() {
        assert_eq!(MCP_PROTOCOL_VERSION, "2026-07-28");
        let state = ServerState::new(RuntimeMode::LocalVault);
        let router = build_router(state);
        assert_unsupported_mcp_methods_return_405(&router).await;

        let (evil_origin_status, _, _) = post_mcp(
            &router,
            &mcp_request(json!(1), "server/discover", JsonMap::new()),
            "server/discover",
            None,
            &[("origin", "https://evil.example.com")],
        )
        .await;
        assert_eq!(evil_origin_status, StatusCode::FORBIDDEN);

        let (evil_host_status, _, evil_host_body) = post_mcp(
            &router,
            &mcp_request(json!(1), "server/discover", JsonMap::new()),
            "server/discover",
            None,
            &[("host", "evil.example.com:3847")],
        )
        .await;
        assert_eq!(evil_host_status, StatusCode::MISDIRECTED_REQUEST);
        assert_eq!(evil_host_body["code"], json!("forbidden_host"));

        let (discover_status, discover_headers, discover_body) = post_mcp(
            &router,
            &mcp_request(json!(1), "server/discover", JsonMap::new()),
            "server/discover",
            None,
            &[
                ("origin", "http://127.0.0.1:3847"),
                ("mcp-session-id", "ignored-legacy-session"),
            ],
        )
        .await;
        assert_eq!(discover_status, StatusCode::OK);
        assert!(
            discover_headers.get("mcp-session-id").is_none(),
            "2026-07-28 server must never emit Mcp-Session-Id"
        );
        assert_eq!(discover_body["result"]["resultType"], json!("complete"));
        assert_eq!(discover_body["result"]["ttlMs"], json!(300_000));
        assert_eq!(discover_body["result"]["cacheScope"], json!("public"));
        assert_eq!(
            discover_body["result"]["supportedVersions"],
            json!(["2026-07-28"])
        );
        assert_eq!(
            discover_body["result"]["capabilities"],
            json!({ "prompts": {}, "resources": {}, "tools": {} })
        );
        assert_eq!(
            discover_body["result"]["_meta"]["io.modelcontextprotocol/serverInfo"]["name"],
            json!("stratomicon-server")
        );

        let (tools_status, _, tools_body) = post_mcp(
            &router,
            &mcp_request(json!(2), "tools/list", JsonMap::new()),
            "tools/list",
            None,
            &[],
        )
        .await;
        assert_eq!(tools_status, StatusCode::OK);
        assert_eq!(tools_body["result"]["resultType"], json!("complete"));
        assert_eq!(tools_body["result"]["ttlMs"], json!(300_000));
        assert_eq!(tools_body["result"]["cacheScope"], json!("public"));
        let tool_names: Vec<&str> = tools_body["result"]["tools"]
            .as_array()
            .expect("tools array")
            .iter()
            .filter_map(|tool| tool["name"].as_str())
            .collect();
        assert_eq!(tool_names.len(), 47);
        assert!(tool_names.contains(&"get_file_preview"));
        assert!(tool_names.contains(&"get_link_graph"));
        assert!(tool_names.contains(&"get_settings"));
        assert!(tool_names.contains(&"get_vault_file_tags"));
        assert!(tool_names.contains(&"list_vault_file_tags"));
        assert!(tool_names.contains(&"query_vault"));
        assert!(tool_names.contains(&"set_vault_file_tags"));
        assert!(tool_names.contains(&"list_sync_conflicts"));
        assert!(tool_names.contains(&"get_sync_conflict"));
        assert!(tool_names.contains(&"get_sync_status"));
        let mut sorted_names = tool_names.clone();
        sorted_names.sort_unstable();
        assert_eq!(
            tool_names, sorted_names,
            "tools/list must return tools sorted ascending by name"
        );
        assert!(
            !tool_names.contains(&"get_config")
                && !tool_names.contains(&"settings_set")
                && !tool_names.contains(&"settings_set_batch")
                && !tool_names.contains(&"settings_remove")
                && !tool_names.contains(&"settings_reset_scope")
                && !tool_names.contains(&"set_plugin_wasm_approval")
                && !tool_names.contains(&"set_global_wasm_enabled")
                && !tool_names.contains(&"set_plugin_host_permissions")
                && !tool_names.contains(&"reveal_file_in_explorer")
                && !tool_names.contains(&"configure_webdav_sync")
                && !tool_names.contains(&"get_webdav_sync_config")
                && !tool_names.contains(&"test_webdav_connection")
                && !tool_names.contains(&"trigger_sync")
                && !tool_names.contains(&"plugin_move_vault_file")
                && !tool_names.contains(&"plugin_rename_folder")
                && !tool_names.contains(&"purge_document_history")
                && !tool_names.contains(&"purge_vault_history")
                && !tool_names.contains(&"resolve_sync_conflict"),
            "privileged trust toggles, desktop explorer commands, destructive history purges, and interactive conflict resolution must not be exposed to MCP agents"
        );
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

        let mut get_missing_params = JsonMap::new();
        get_missing_params.insert("name".to_owned(), json!("get_entity"));
        get_missing_params.insert("arguments".to_owned(), json!({ "entityId": "4wElC0mE1a" }));
        let (err_tool_status, _, err_tool_body) = post_mcp(
            &router,
            &mcp_request(json!(3), "tools/call", get_missing_params),
            "tools/call",
            Some("get_entity"),
            &[],
        )
        .await;
        assert_eq!(err_tool_status, StatusCode::OK);
        assert_eq!(err_tool_body["result"]["resultType"], json!("complete"));
        assert_eq!(err_tool_body["result"]["isError"], json!(true));
        assert_eq!(
            err_tool_body["result"]["structuredContent"]["code"],
            json!("vault_not_open")
        );

        let mut open_params = JsonMap::new();
        open_params.insert("name".to_owned(), json!("open_vault"));
        open_params.insert(
            "arguments".to_owned(),
            json!({ "rawPath": vault_str, "seedIfEmpty": true }),
        );
        let (open_status, _, open_body) = post_mcp(
            &router,
            &mcp_request(json!(4), "tools/call", open_params),
            "tools/call",
            Some("open_vault"),
            &[],
        )
        .await;
        assert_eq!(open_status, StatusCode::OK);
        assert_eq!(open_body["result"]["resultType"], json!("complete"));
        assert_eq!(open_body["result"]["isError"], json!(false));

        let mut create_params = JsonMap::new();
        create_params.insert("name".to_owned(), json!("create_entity"));
        create_params.insert(
            "arguments".to_owned(),
            json!({
                "directive": "document",
                "relativePath": "notes/MCP Note.nom",
                "title": "MCP Note",
                "fields": [
                    { "name": "doc_spec", "arguments": [{ "kind": "bare", "value": "0.1.0" }] },
                    { "name": "template", "arguments": [{ "kind": "bare", "value": "8tPlT4sK1b" }] }
                ],
                "blocks": []
            }),
        );
        let (create_status, _, create_body) = post_mcp(
            &router,
            &mcp_request(json!(5), "tools/call", create_params),
            "tools/call",
            Some("create_entity"),
            &[],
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

        let mut move_params = JsonMap::new();
        move_params.insert("name".to_owned(), json!("move_entity"));
        move_params.insert(
            "arguments".to_owned(),
            json!({ "entityId": created_id, "newRelativePath": "archive/MCP Renamed.nom" }),
        );
        let (move_status, _, move_body) = post_mcp(
            &router,
            &mcp_request(json!(6), "tools/call", move_params),
            "tools/call",
            Some("move_entity"),
            &[],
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

        verify_mcp_resources_and_prompts(&router, &created_id).await;
        let _ = fs::remove_dir_all(&temp_vault);
    }

    async fn verify_mcp_resources_and_prompts(router: &Router, created_id: &str) {
        let (res_list_status, _, res_list_body) = post_mcp(
            router,
            &mcp_request(json!(7), "resources/list", JsonMap::new()),
            "resources/list",
            None,
            &[],
        )
        .await;
        assert_eq!(res_list_status, StatusCode::OK);
        assert_eq!(res_list_body["result"]["resultType"], json!("complete"));
        assert_eq!(res_list_body["result"]["ttlMs"], json!(0));
        assert_eq!(res_list_body["result"]["cacheScope"], json!("private"));
        assert!(res_list_body["result"]["resources"]
            .as_array()
            .expect("resources array")
            .iter()
            .any(|entry| entry["uri"] == "stratomicon://settings"));
        assert!(res_list_body["result"]["resources"]
            .as_array()
            .expect("resources array")
            .iter()
            .all(|entry| entry["uri"] != "stratomicon://config"));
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
            &mcp_request(json!(8), "resources/templates/list", JsonMap::new()),
            "resources/templates/list",
            None,
            &[],
        )
        .await;
        assert_eq!(tpl_status, StatusCode::OK);
        assert_eq!(tpl_body["result"]["ttlMs"], json!(300_000));
        assert_eq!(tpl_body["result"]["cacheScope"], json!("public"));
        assert_eq!(
            tpl_body["result"]["resourceTemplates"]
                .as_array()
                .expect("resourceTemplates")
                .len(),
            3
        );

        let entity_uri = format!("stratomicon://entities/{created_id}");
        let mut read_raw_params = JsonMap::new();
        read_raw_params.insert("uri".to_owned(), json!(entity_uri));
        let (read_raw_status, _, read_raw_body) = post_mcp(
            router,
            &mcp_request(json!(9), "resources/read", read_raw_params),
            "resources/read",
            Some(&entity_uri),
            &[],
        )
        .await;
        assert_eq!(read_raw_status, StatusCode::OK);
        assert_eq!(read_raw_body["result"]["resultType"], json!("complete"));
        assert_eq!(read_raw_body["result"]["ttlMs"], json!(0));
        assert_eq!(read_raw_body["result"]["cacheScope"], json!("private"));
        assert!(read_raw_body["result"]["contents"][0]["text"]
            .as_str()
            .expect("raw .nom text")
            .contains(created_id));

        let detail_uri = format!("stratomicon://entities/{created_id}/detail");
        let mut read_detail_params = JsonMap::new();
        read_detail_params.insert("uri".to_owned(), json!(detail_uri));
        let (read_detail_status, _, read_detail_body) = post_mcp(
            router,
            &mcp_request(json!(10), "resources/read", read_detail_params),
            "resources/read",
            Some(&detail_uri),
            &[],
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
        verify_mcp_prompts(router, created_id).await;
    }

    async fn verify_mcp_prompts(router: &Router, created_id: &str) {
        let (prompts_status, _, prompts_body) = post_mcp(
            router,
            &mcp_request(json!(11), "prompts/list", JsonMap::new()),
            "prompts/list",
            None,
            &[],
        )
        .await;
        assert_eq!(prompts_status, StatusCode::OK);
        assert_eq!(prompts_body["result"]["ttlMs"], json!(300_000));
        assert_eq!(prompts_body["result"]["cacheScope"], json!("public"));
        let prompt_names: Vec<&str> = prompts_body["result"]["prompts"]
            .as_array()
            .expect("prompts")
            .iter()
            .filter_map(|entry| entry["name"].as_str())
            .collect();
        assert_eq!(prompt_names, vec!["draft_nom_entity", "summarize_entity"]);

        let mut summarize_params = JsonMap::new();
        summarize_params.insert("name".to_owned(), json!("summarize_entity"));
        summarize_params.insert("arguments".to_owned(), json!({ "entity_id": created_id }));
        let (prompt_get_status, _, prompt_get_body) = post_mcp(
            router,
            &mcp_request(json!(12), "prompts/get", summarize_params),
            "prompts/get",
            Some("summarize_entity"),
            &[],
        )
        .await;
        assert_eq!(prompt_get_status, StatusCode::OK);
        assert_eq!(prompt_get_body["result"]["resultType"], json!("complete"));
        assert!(prompt_get_body["result"]["messages"][0]["content"]["text"]
            .as_str()
            .expect("prompt text")
            .contains("archive/MCP Renamed.nom"));

        let mut draft_params = JsonMap::new();
        draft_params.insert("name".to_owned(), json!("draft_nom_entity"));
        draft_params.insert(
            "arguments".to_owned(),
            json!({ "title": "Clean syntax note" }),
        );
        let (draft_status, _, draft_body) = post_mcp(
            router,
            &mcp_request(json!(13), "prompts/get", draft_params),
            "prompts/get",
            Some("draft_nom_entity"),
            &[],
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
    fn mcp_dispatcher_rejects_batches_null_ids_and_enforces_2026_07_28_error_codes() {
        let state = ServerState::new(RuntimeMode::LocalVault);

        let parse_err = expect_mcp_response(
            handle_mcp_raw_message(&state, b"{not valid json"),
            "malformed JSON must return JSON-RPC parse error",
        );
        assert_eq!(parse_err["error"]["code"], json!(-32700));
        assert!(
            parse_err.get("id").is_none(),
            "parse error must omit id rather than emitting id: null"
        );

        let oversized = vec![b' '; MAX_MCP_MESSAGE_BYTES + 1];
        let oversized_err = expect_mcp_response(
            handle_mcp_raw_message(&state, &oversized),
            "oversized message must return Invalid Request",
        );
        assert_eq!(oversized_err["error"]["code"], json!(-32600));
        assert!(oversized_err.get("id").is_none());

        let batch = json!([mcp_request(json!(1), "server/discover", JsonMap::new())]);
        let batch_err = expect_mcp_response(
            handle_mcp_raw_message(&state, batch.to_string().as_bytes()),
            "batch arrays must be rejected in MCP 2026-07-28",
        );
        assert_eq!(batch_err["error"]["code"], json!(-32600));
        assert!(batch_err.get("id").is_none());

        let null_id_err = expect_mcp_response(
            handle_mcp_raw_message(
                &state,
                mcp_request(Value::Null, "server/discover", JsonMap::new())
                    .to_string()
                    .as_bytes(),
            ),
            "null request id must fail with -32600",
        );
        assert_eq!(null_id_err["error"]["code"], json!(-32600));
        assert!(null_id_err.get("id").is_none());

        let unknown_err = expect_mcp_response(
            handle_mcp_raw_message(
                &state,
                mcp_request(json!("u1"), "unknown/method", JsonMap::new())
                    .to_string()
                    .as_bytes(),
            ),
            "unknown method must return -32601",
        );
        assert_eq!(unknown_err["id"], json!("u1"));
        assert_eq!(unknown_err["error"]["code"], json!(-32601));
    }

    #[tokio::test]
    async fn mcp_stdio_loop_processes_stateless_requests_cancellations_and_errors_cleanly() {
        let state = ServerState::new(RuntimeMode::LocalVault);
        let discover = mcp_request(json!(1), "server/discover", JsonMap::new()).to_string();
        let cancel = json!({
            "jsonrpc": "2.0",
            "method": "notifications/cancelled",
            "params": { "requestId": 1, "reason": "user aborted" }
        })
        .to_string();
        let legacy_init = json!({
            "jsonrpc": "2.0",
            "id": 2,
            "method": "initialize",
            "params": { "protocolVersion": "2025-11-25", "capabilities": {} }
        })
        .to_string();
        let mut status_params = JsonMap::new();
        status_params.insert("name".to_owned(), json!("get_runtime_status"));
        status_params.insert("arguments".to_owned(), json!({}));
        let call_status = mcp_request(json!(3), "tools/call", status_params).to_string();

        let input = format!("{discover}\n{cancel}\n{legacy_init}\nnot-json\n\n{call_status}\n");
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
        assert_eq!(r1["result"]["resultType"], json!("complete"));
        assert_eq!(r1["result"]["supportedVersions"], json!(["2026-07-28"]));

        let r2: Value = serde_json::from_str(lines[1]).expect("line 2 JSON");
        assert_eq!(r2["id"], json!(2));
        assert_eq!(r2["error"]["code"], json!(-32602));
        assert!(
            r2["error"]["message"]
                .as_str()
                .unwrap_or("")
                .contains("2026-07-28"),
            "legacy initialize failure must mention 2026-07-28: {r2}"
        );

        let r3: Value = serde_json::from_str(lines[2]).expect("line 3 JSON");
        assert_eq!(r3["error"]["code"], json!(-32700));
        assert!(r3.get("id").is_none());

        let r4: Value = serde_json::from_str(lines[3]).expect("line 4 JSON");
        assert_eq!(r4["id"], json!(3));
        assert_eq!(r4["result"]["resultType"], json!("complete"));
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
        let vault_str = temp_vault.to_str().expect("utf8 path");

        let mut open_params = JsonMap::new();
        open_params.insert("name".to_owned(), json!("open_vault"));
        open_params.insert(
            "arguments".to_owned(),
            json!({ "rawPath": vault_str, "seedIfEmpty": false }),
        );
        let (open_status, _, open_body) = post_mcp(
            &router,
            &mcp_request(json!(10), "tools/call", open_params),
            "tools/call",
            Some("open_vault"),
            &[],
        )
        .await;
        assert_eq!(open_status, StatusCode::OK);
        assert_eq!(open_body["result"]["isError"], json!(false));

        let mut move_params = JsonMap::new();
        move_params.insert("name".to_owned(), json!("move_vault_file"));
        move_params.insert(
            "arguments".to_owned(),
            json!({
                "oldRelativePath": "docs/notes.txt",
                "newRelativePath": "archive/renamed.txt"
            }),
        );
        let (move_status, _, move_body) = post_mcp(
            &router,
            &mcp_request(json!(11), "tools/call", move_params),
            "tools/call",
            Some("move_vault_file"),
            &[],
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
        let vault_str = temp_vault.to_str().expect("utf8 path");

        let mut open_params = JsonMap::new();
        open_params.insert("name".to_owned(), json!("open_vault"));
        open_params.insert(
            "arguments".to_owned(),
            json!({ "rawPath": vault_str, "seedIfEmpty": false }),
        );
        let (open_status, _, open_body) = post_mcp(
            &router,
            &mcp_request(json!(20), "tools/call", open_params),
            "tools/call",
            Some("open_vault"),
            &[],
        )
        .await;
        assert_eq!(open_status, StatusCode::OK);
        assert_eq!(open_body["result"]["isError"], json!(false));

        let mut rename_params = JsonMap::new();
        rename_params.insert("name".to_owned(), json!("rename_folder"));
        rename_params.insert(
            "arguments".to_owned(),
            json!({ "oldRelativePath": "docs", "newName": "guides" }),
        );
        let (rename_status, _, rename_body) = post_mcp(
            &router,
            &mcp_request(json!(21), "tools/call", rename_params),
            "tools/call",
            Some("rename_folder"),
            &[],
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

        let mut folder_err_params = JsonMap::new();
        folder_err_params.insert("name".to_owned(), json!("rename_folder"));
        folder_err_params.insert(
            "arguments".to_owned(),
            json!({ "oldRelativePath": "guides", "newName": "archive" }),
        );
        let (folder_err_status, _, folder_err_body) = post_mcp(
            &router,
            &mcp_request(json!(22), "tools/call", folder_err_params),
            "tools/call",
            Some("rename_folder"),
            &[],
        )
        .await;
        assert_eq!(folder_err_status, StatusCode::OK);
        assert_eq!(folder_err_body["result"]["isError"], json!(true));
        assert_eq!(
            folder_err_body["result"]["structuredContent"]["code"],
            json!("folder_already_exists")
        );

        let mut file_err_params = JsonMap::new();
        file_err_params.insert("name".to_owned(), json!("rename_folder"));
        file_err_params.insert(
            "arguments".to_owned(),
            json!({ "oldRelativePath": "guides", "newName": "README" }),
        );
        let (file_err_status, _, file_err_body) = post_mcp(
            &router,
            &mcp_request(json!(23), "tools/call", file_err_params),
            "tools/call",
            Some("rename_folder"),
            &[],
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

        let mut zero_params = JsonMap::new();
        zero_params.insert("name".to_owned(), json!("list_entities"));
        zero_params.insert("arguments".to_owned(), json!({ "limit": 0 }));
        let (zero_status, _, zero_body) = post_mcp(
            &router,
            &mcp_request(json!(30), "tools/call", zero_params),
            "tools/call",
            Some("list_entities"),
            &[],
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

        let mut huge_params = JsonMap::new();
        huge_params.insert("name".to_owned(), json!("list_entities"));
        huge_params.insert("arguments".to_owned(), json!({ "limit": 99_999 }));
        let (huge_status, _, huge_body) = post_mcp(
            &router,
            &mcp_request(json!(31), "tools/call", huge_params),
            "tools/call",
            Some("list_entities"),
            &[],
        )
        .await;
        assert_eq!(huge_status, StatusCode::OK);
        assert_eq!(huge_body["result"]["isError"], json!(false));

        let slash_uri = "stratomicon://entities/abc%2Fdef";
        let mut slash_params = JsonMap::new();
        slash_params.insert("uri".to_owned(), json!(slash_uri));
        let (slash_status, _, slash_body) = post_mcp(
            &router,
            &mcp_request(json!(32), "resources/read", slash_params),
            "resources/read",
            Some(slash_uri),
            &[],
        )
        .await;
        assert_eq!(slash_status, StatusCode::OK);
        assert_eq!(slash_body["error"]["code"], json!(-32602));
        assert_eq!(slash_body["error"]["data"]["uri"], json!(slash_uri));

        let mut prompt_params = JsonMap::new();
        prompt_params.insert("name".to_owned(), json!("draft_nom_entity"));
        prompt_params.insert(
            "arguments".to_owned(),
            json!({ "title": "Explicit Directive", "directive": "custom_card" }),
        );
        let (prompt_status, _, prompt_body) = post_mcp(
            &router,
            &mcp_request(json!(33), "prompts/get", prompt_params),
            "prompts/get",
            Some("draft_nom_entity"),
            &[],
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

        let mut params = JsonMap::new();
        params.insert("uri".to_owned(), json!("stratomicon://runtime/status"));
        let poisoned_reply = expect_mcp_response(
            handle_mcp_raw_message(
                &poisoned_state,
                mcp_request(json!(34), "resources/read", params)
                    .to_string()
                    .as_bytes(),
            ),
            "poisoned resource read must respond",
        );
        assert_eq!(
            poisoned_reply["error"]["code"],
            json!(-32603),
            "internal state unavailability must preserve JSONRPC_INTERNAL_ERROR (-32603)"
        );
    }

    #[tokio::test]
    async fn mcp_exposes_occ_schemas_returns_revisions_and_reports_structured_conflicts() {
        let vault_dir = unique_temp_vault("occ-mcp");
        let vault_str = vault_dir.to_str().expect("utf8 path");
        let state = ServerState::new(RuntimeMode::LocalVault);
        state
            .configure_core_plugins_dir(&core_plugins_dir())
            .expect("core plugins");
        state.open_vault(Some(vault_str), true).expect("open vault");
        fs::write(vault_dir.join("scratch.txt"), "initial text").expect("seed scratch.txt");
        let router = build_router(state);

        // 1. tools/list schemas declare expectedRevision required on content writes and optional on structural ops.
        let (tools_status, _, tools_body) = post_mcp(
            &router,
            &mcp_request(json!(101), "tools/list", JsonMap::new()),
            "tools/list",
            None,
            &[],
        )
        .await;
        assert_eq!(tools_status, StatusCode::OK);
        let tools = tools_body["result"]["tools"]
            .as_array()
            .expect("tools array");
        for required_tool in ["save_entity", "save_raw_nom", "save_raw_text_file"] {
            let tool = tools
                .iter()
                .find(|entry| entry["name"] == required_tool)
                .expect("required OCC tool must exist in MCP schema");
            let required_fields = tool["inputSchema"]["required"]
                .as_array()
                .expect("required fields");
            assert!(
                required_fields
                    .iter()
                    .any(|item| item == "expectedRevision"),
                "{required_tool} must require expectedRevision in inputSchema"
            );
            assert!(
                tool["inputSchema"]["properties"]["expectedRevision"].is_object(),
                "{required_tool} must document expectedRevision property"
            );
        }
        for optional_tool in ["delete_entity", "move_entity", "move_vault_file"] {
            let tool = tools
                .iter()
                .find(|entry| entry["name"] == optional_tool)
                .expect("optional OCC tool must exist in MCP schema");
            assert!(
                tool["inputSchema"]["properties"]["expectedRevision"].is_object(),
                "{optional_tool} must expose optional expectedRevision property"
            );
        }

        // 2. get_entity returns revision; save_entity with valid revision succeeds and updates revision.
        let mut get_params = JsonMap::new();
        get_params.insert("name".to_owned(), json!("get_entity"));
        get_params.insert("arguments".to_owned(), json!({ "entityId": "4wElC0mE1a" }));
        let (get_status, _, get_body) = post_mcp(
            &router,
            &mcp_request(json!(102), "tools/call", get_params),
            "tools/call",
            Some("get_entity"),
            &[],
        )
        .await;
        assert_eq!(get_status, StatusCode::OK);
        let entity_detail = &get_body["result"]["structuredContent"];
        let rev1 = entity_detail["revision"]
            .as_str()
            .expect("get_entity must return revision")
            .to_owned();
        assert!(rev1.starts_with("sha256:") && rev1.len() == 71);

        let mut updated_file = entity_detail["file"].clone();
        updated_file["entity"]["blocks"]
            .as_array_mut()
            .expect("blocks")
            .push(json!({
                "id": "b1McP1",
                "directive": "text",
                "children": [{
                    "kind": "field",
                    "name": "body",
                    "arguments": [{ "kind": "quoted", "value": "MCP updated block" }]
                }]
            }));
        let mut save_ok_params = JsonMap::new();
        save_ok_params.insert("name".to_owned(), json!("save_entity"));
        save_ok_params.insert(
            "arguments".to_owned(),
            json!({ "file": updated_file, "expectedRevision": rev1 }),
        );
        let (save_ok_status, _, save_ok_body) = post_mcp(
            &router,
            &mcp_request(json!(103), "tools/call", save_ok_params),
            "tools/call",
            Some("save_entity"),
            &[],
        )
        .await;
        assert_eq!(save_ok_status, StatusCode::OK);
        assert_eq!(save_ok_body["result"]["isError"], json!(false));
        let rev2 = save_ok_body["result"]["structuredContent"]["revision"]
            .as_str()
            .expect("save_entity must return new revision")
            .to_owned();
        assert_ne!(rev2, rev1);
        let disk_after_valid_save =
            fs::read_to_string(vault_dir.join("Welcome to Stratomicon.nom")).expect("read disk");

        // 3. Stale save_entity with rev1 fails with structured revision_conflict without modifying disk.
        let mut stale_save_params = JsonMap::new();
        stale_save_params.insert("name".to_owned(), json!("save_entity"));
        stale_save_params.insert(
            "arguments".to_owned(),
            json!({ "file": entity_detail["file"], "expectedRevision": rev1 }),
        );
        let (stale_status, _, stale_body) = post_mcp(
            &router,
            &mcp_request(json!(104), "tools/call", stale_save_params),
            "tools/call",
            Some("save_entity"),
            &[],
        )
        .await;
        assert_eq!(stale_status, StatusCode::OK);
        assert_eq!(stale_body["result"]["isError"], json!(true));
        assert_eq!(
            stale_body["result"]["structuredContent"]["code"],
            json!("revision_conflict")
        );
        assert_eq!(
            stale_body["result"]["structuredContent"]["expectedRevision"],
            json!(rev1)
        );
        assert_eq!(
            stale_body["result"]["structuredContent"]["currentRevision"],
            json!(rev2)
        );
        assert!(stale_body["result"]["content"][0]["text"]
            .as_str()
            .is_some_and(|text| text.contains("Re-read")));
        assert_eq!(
            fs::read_to_string(vault_dir.join("Welcome to Stratomicon.nom"))
                .expect("read disk after conflict"),
            disk_after_valid_save,
            "stale MCP write must leave file untouched on disk"
        );

        // 4. open_vault_file returns revision for raw text and rejects stale save_raw_text_file.
        let mut open_txt_params = JsonMap::new();
        open_txt_params.insert("name".to_owned(), json!("open_vault_file"));
        open_txt_params.insert(
            "arguments".to_owned(),
            json!({ "relativePath": "scratch.txt" }),
        );
        let (open_txt_status, _, open_txt_body) = post_mcp(
            &router,
            &mcp_request(json!(105), "tools/call", open_txt_params),
            "tools/call",
            Some("open_vault_file"),
            &[],
        )
        .await;
        assert_eq!(open_txt_status, StatusCode::OK);
        let txt_rev1 = open_txt_body["result"]["structuredContent"]["revision"]
            .as_str()
            .expect("open_vault_file must return revision")
            .to_owned();
        fs::write(vault_dir.join("scratch.txt"), "external change").expect("external edit");

        let mut stale_txt_params = JsonMap::new();
        stale_txt_params.insert("name".to_owned(), json!("save_raw_text_file"));
        stale_txt_params.insert(
            "arguments".to_owned(),
            json!({
                "relativePath": "scratch.txt",
                "content": "stale mcp overwrite",
                "expectedRevision": txt_rev1
            }),
        );
        let (stale_txt_status, _, stale_txt_body) = post_mcp(
            &router,
            &mcp_request(json!(106), "tools/call", stale_txt_params),
            "tools/call",
            Some("save_raw_text_file"),
            &[],
        )
        .await;
        assert_eq!(stale_txt_status, StatusCode::OK);
        assert_eq!(stale_txt_body["result"]["isError"], json!(true));
        assert_eq!(
            stale_txt_body["result"]["structuredContent"]["code"],
            json!("revision_conflict")
        );
        assert_eq!(
            fs::read_to_string(vault_dir.join("scratch.txt")).expect("read scratch.txt"),
            "external change"
        );

        let _ = fs::remove_dir_all(&vault_dir);
    }

    #[tokio::test]
    async fn mcp_exposes_get_index_health_and_repair_index_tools() {
        let vault_dir = unique_temp_vault("mcp-index-health");
        let vault_str = vault_dir.to_str().expect("utf8 path");
        let state = ServerState::new(RuntimeMode::LocalVault);
        state
            .configure_core_plugins_dir(&core_plugins_dir())
            .expect("core plugins");
        state.open_vault(Some(vault_str), true).expect("open vault");
        let router = build_router(state);

        let mut health_params = JsonMap::new();
        health_params.insert("name".to_owned(), json!("get_index_health"));
        health_params.insert("arguments".to_owned(), json!({}));
        let (health_status, _, health_body) = post_mcp(
            &router,
            &mcp_request(json!(201), "tools/call", health_params),
            "tools/call",
            Some("get_index_health"),
            &[],
        )
        .await;
        assert_eq!(health_status, StatusCode::OK);
        assert_eq!(health_body["result"]["isError"], json!(false));
        assert_eq!(
            health_body["result"]["structuredContent"]["status"],
            json!("current")
        );
        assert_eq!(
            health_body["result"]["structuredContent"]["recoveryRequired"],
            json!(false)
        );

        let mut repair_params = JsonMap::new();
        repair_params.insert("name".to_owned(), json!("repair_index"));
        repair_params.insert("arguments".to_owned(), json!({ "forceRebuild": true }));
        let (repair_status, _, repair_body) = post_mcp(
            &router,
            &mcp_request(json!(202), "tools/call", repair_params),
            "tools/call",
            Some("repair_index"),
            &[],
        )
        .await;
        assert_eq!(repair_status, StatusCode::OK);
        assert_eq!(repair_body["result"]["isError"], json!(false));
        assert_eq!(
            repair_body["result"]["structuredContent"]["action"],
            json!("full_rebuild")
        );
        assert_eq!(
            repair_body["result"]["structuredContent"]["health"]["status"],
            json!("current")
        );

        let _ = fs::remove_dir_all(&vault_dir);
    }
}
