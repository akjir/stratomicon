// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Regression tests for MCP schema/argument hardening (B2, B3), token efficiency (T1-T5),
//! static result caching (A2), and lock-free inline dispatch / `CoreBridge` routing (A1).

#![forbid(unsafe_code)]

#[cfg(test)]
mod tests {
    use std::fs;
    use std::path::PathBuf;
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::sync::{Arc, Mutex};
    use std::time::{Duration, SystemTime, UNIX_EPOCH};

    use axum::body::Body;
    use axum::http::{header, Method, Request, StatusCode};
    use axum::Router;
    use http_body_util::BodyExt;
    use serde_json::{json, Map as JsonMap, Value};
    use stratomicon_core::{CoreApi, RuntimeMode};
    use stratomicon_protocol::ConfigScopeDto;
    use stratomicon_server::{
        build_router, handle_mcp_value, McpOutcome, ServerHostMode, ServerState,
        MCP_PROTOCOL_VERSION,
    };
    use tower::ServiceExt;

    static TEST_VAULT_SEQUENCE: AtomicU64 = AtomicU64::new(0);

    fn unique_temp_vault(label: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_or(0, |duration| duration.as_nanos());
        let sequence = TEST_VAULT_SEQUENCE.fetch_add(1, Ordering::Relaxed);
        std::env::temp_dir().join(format!(
            "stratomicon-server-eff-{label}-{}-{nanos}-{sequence}",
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
                "name": "stratomicon-efficiency-test",
                "version": "1.0.0"
            }
        })
    }

    fn mcp_request(id: i64, method: &str, mut params: JsonMap<String, Value>) -> Value {
        params.insert("_meta".to_owned(), default_meta());
        json!({
            "jsonrpc": "2.0",
            "id": id,
            "method": method,
            "params": Value::Object(params)
        })
    }

    fn call_mcp_sync(
        state: &ServerState,
        id: i64,
        method: &str,
        params: JsonMap<String, Value>,
    ) -> Value {
        let payload = match handle_mcp_value(state, mcp_request(id, method, params)) {
            McpOutcome::Response { payload, .. } => Some(payload),
            McpOutcome::NoResponse => None,
        };
        payload.expect("expected MCP response")
    }

    fn call_tool_sync(state: &ServerState, id: i64, name: &str, arguments: Value) -> Value {
        let mut params = JsonMap::new();
        params.insert("name".to_owned(), json!(name));
        params.insert("arguments".to_owned(), arguments);
        call_mcp_sync(state, id, "tools/call", params)
    }

    async fn post_mcp_http(
        router: &Router,
        payload: &Value,
        method: &str,
        mcp_name: Option<&str>,
    ) -> (StatusCode, Vec<u8>) {
        let mut builder = Request::builder()
            .method(Method::POST)
            .uri("/mcp")
            .header(header::HOST, "127.0.0.1:3847")
            .header(header::CONTENT_TYPE, "application/json")
            .header(header::ACCEPT, "application/json, text/event-stream")
            .header("mcp-protocol-version", MCP_PROTOCOL_VERSION)
            .header("mcp-method", method);
        if let Some(name) = mcp_name {
            builder = builder.header("mcp-name", name);
        }
        let request = builder
            .body(Body::from(payload.to_string()))
            .expect("build MCP HTTP request");
        let response = router
            .clone()
            .oneshot(request)
            .await
            .expect("MCP HTTP oneshot");
        let status = response.status();
        let bytes = response
            .into_body()
            .collect()
            .await
            .expect("collect body")
            .to_bytes()
            .to_vec();
        (status, bytes)
    }

    fn assert_no_null_or_empty_array_values(value: &Value, path: &str) {
        match value {
            Value::Object(map) => {
                for (key, entry) in map {
                    let child_path = format!("{path}.{key}");
                    if key != "currentRevision" {
                        assert!(
                            !entry.is_null(),
                            "unexpected null value at `{child_path}` in compact MCP payload"
                        );
                    }
                    if let Value::Array(items) = entry {
                        assert!(
                            !items.is_empty(),
                            "unexpected empty array at `{child_path}` in compact MCP payload"
                        );
                    }
                    assert_no_null_or_empty_array_values(entry, &child_path);
                }
            }
            Value::Array(items) => {
                for (index, item) in items.iter().enumerate() {
                    assert_no_null_or_empty_array_values(item, &format!("{path}[{index}]"));
                }
            }
            _ => {}
        }
    }

    #[test]
    fn mcp_payload_metrics_and_efficiency_contracts() {
        let vault_dir = unique_temp_vault("metrics");
        let state = ServerState::new(RuntimeMode::LocalVault);
        state
            .configure_core_plugins_dir(&core_plugins_dir())
            .expect("core plugins");
        let _ = state
            .open_vault(Some(vault_dir.to_str().expect("utf8")), true)
            .expect("open seeded vault");

        let tools_list = call_mcp_sync(&state, 1, "tools/list", JsonMap::new());
        let tools_list_bytes = serde_json::to_string(&tools_list).expect("serialize").len();

        let mut schema_res_params = JsonMap::new();
        schema_res_params.insert("uri".to_owned(), json!("stratomicon://schema"));
        let schema_resource = call_mcp_sync(&state, 2, "resources/read", schema_res_params);
        let schema_resource_text = schema_resource["result"]["contents"][0]["text"]
            .as_str()
            .expect("schema resource text");
        let schema_resource_bytes = schema_resource_text.len();

        let get_schema = call_tool_sync(&state, 3, "get_active_schema", json!({}));
        let get_schema_bytes = serde_json::to_string(&get_schema).expect("serialize").len();

        let get_entity =
            call_tool_sync(&state, 4, "get_entity", json!({ "entityId": "4wElC0mE1a" }));
        let get_entity_bytes = serde_json::to_string(&get_entity).expect("serialize").len();

        let open_vault = call_tool_sync(
            &state,
            5,
            "open_vault",
            json!({ "rawPath": vault_dir.to_str().expect("utf8"), "seedIfEmpty": false }),
        );
        let open_vault_bytes = serde_json::to_string(&open_vault).expect("serialize").len();

        let get_config = call_tool_sync(&state, 6, "get_config", json!({}));
        let get_config_bytes = serde_json::to_string(&get_config).expect("serialize").len();

        // B2: append_block, insert_block_after, update_block examples must instruct field `body`, not `content`.
        let tools = tools_list["result"]["tools"]
            .as_array()
            .expect("tools array");
        for name in ["append_block", "insert_block_after", "update_block"] {
            let tool = tools
                .iter()
                .find(|entry| entry["name"] == name)
                .expect("tool exists");
            let serialized = tool.to_string();
            assert!(
                !serialized.contains(r#"\"name\": \"content\""#),
                "tool `{name}` must not instruct wrong text block field `content`: {serialized}"
            );
            assert!(
                serialized.contains("body"),
                "tool `{name}` example should reference `body`: {serialized}"
            );
        }

        // B3: all 42 tools must declare additionalProperties: false at top-level inputSchema.
        for tool in tools {
            let name = tool["name"].as_str().expect("tool name");
            assert_eq!(
                tool["inputSchema"]["additionalProperties"],
                json!(false),
                "tool `{name}` must declare closed top-level object schema (additionalProperties: false)"
            );
        }

        // T1: tool_success content[0].text must be a concise 1-line summary, not JSON-escaped payload duplication.
        let entity_text = get_entity["result"]["content"][0]["text"]
            .as_str()
            .expect("content[0].text");
        assert!(
            entity_text.len() < 120 && !entity_text.contains("rawNom"),
            "tool_success must emit a concise summary instead of duplicating structuredContent: {entity_text}"
        );

        // T2: open_vault returns compact summary without full entities/files/folders arrays.
        let open_sc = &open_vault["result"]["structuredContent"];
        assert!(open_sc.get("vaultPath").is_some());
        assert!(open_sc.get("stats").is_some());
        assert!(open_sc.get("indexHealth").is_some());
        assert!(open_sc["entityCount"].as_u64().unwrap_or(0) >= 6);
        assert!(open_sc["fileCount"].as_u64().unwrap_or(0) >= 6);
        assert!(open_sc.get("folderCount").is_some());
        assert!(
            open_sc.get("entities").is_none(),
            "MCP open_vault must omit entities array"
        );
        assert!(
            open_sc.get("files").is_none(),
            "MCP open_vault must omit files array"
        );
        assert!(
            open_sc.get("folders").is_none(),
            "MCP open_vault must omit folders array"
        );

        // T2: get_config omits duplicate rawNom in MCP output.
        let config_sc = &get_config["result"]["structuredContent"];
        assert!(config_sc.get("modules").is_some());
        assert!(config_sc.get("plugins").is_some());
        assert!(
            config_sc.get("rawNom").is_none(),
            "MCP get_config must omit rawNom"
        );

        // T2: list_entities defaults to limit 50 (matching query_vault).
        let list_entities = call_tool_sync(&state, 7, "list_entities", json!({}));
        assert_eq!(list_entities["result"]["isError"], json!(false));
        assert_eq!(
            list_entities["result"]["structuredContent"]["limit"],
            json!(50)
        );

        // T4: resources/read stratomicon://schema emits compact JSON without pretty-print indentation.
        assert!(
            !schema_resource_text.contains("\n  "),
            "resources/read JSON must be compact without pretty indentation"
        );

        // T5: get_active_schema strips redundant nulls and empty arrays.
        assert_no_null_or_empty_array_values(
            &get_schema["result"]["structuredContent"],
            "get_active_schema",
        );

        // T5: entity patches & change groups strip redundant nulls and empty arrays.
        let rev0 = get_entity["result"]["structuredContent"]["revision"]
            .as_str()
            .expect("rev0")
            .to_owned();
        let group = call_tool_sync(
            &state,
            8,
            "begin_change_group",
            json!({ "title": "Compact test" }),
        );
        assert_eq!(group["result"]["isError"], json!(false));
        assert_no_null_or_empty_array_values(
            &group["result"]["structuredContent"],
            "begin_change_group",
        );
        let group_id = group["result"]["structuredContent"]["changeGroupId"]
            .as_str()
            .expect("groupId")
            .to_owned();

        let appended = call_tool_sync(
            &state,
            9,
            "append_block",
            json!({
                "entityId": "4wElC0mE1a",
                "expectedRevision": rev0,
                "changeGroupId": group_id,
                "block": {
                    "directive": "text",
                    "children": [{
                        "kind": "field",
                        "name": "body",
                        "arguments": [{ "kind": "quoted", "value": "Compact block" }]
                    }]
                }
            }),
        );
        assert_eq!(appended["result"]["isError"], json!(false));
        assert_no_null_or_empty_array_values(
            &appended["result"]["structuredContent"],
            "append_block",
        );

        let finished = call_tool_sync(
            &state,
            10,
            "finish_change_group",
            json!({ "changeGroupId": group_id }),
        );
        assert_eq!(finished["result"]["isError"], json!(false));
        assert_no_null_or_empty_array_values(
            &finished["result"]["structuredContent"],
            "finish_change_group",
        );

        // T2: get_history_snapshot omits bytesBase64 for UTF-8 snapshots.
        let history = call_tool_sync(
            &state,
            11,
            "list_document_history",
            json!({ "changeGroupId": group_id }),
        );
        let entry_id = history["result"]["structuredContent"]["entries"][0]["entryId"]
            .as_str()
            .expect("entryId")
            .to_owned();
        let snap = call_tool_sync(
            &state,
            12,
            "get_history_snapshot",
            json!({ "entryId": entry_id }),
        );
        assert_eq!(snap["result"]["isError"], json!(false));
        assert_eq!(snap["result"]["structuredContent"]["isUtf8"], json!(true));
        assert!(snap["result"]["structuredContent"]["content"].is_string());
        assert!(
            snap["result"]["structuredContent"]
                .get("bytesBase64")
                .is_none(),
            "UTF-8 MCP history snapshot must omit redundant bytesBase64"
        );

        // T2: get_history_snapshot preserves bytesBase64 for non-UTF-8 binary snapshots.
        fs::write(vault_dir.join("raw.bin"), b"\x00\xFF\x02").expect("seed binary file");
        let _ = state
            .core()
            .delete_vault_file("raw.bin", None)
            .expect("delete binary file to capture pre-delete history snapshot");
        let bin_history = call_tool_sync(
            &state,
            13,
            "list_document_history",
            json!({ "relativePath": "raw.bin" }),
        );
        let bin_entry_id = bin_history["result"]["structuredContent"]["entries"][0]["entryId"]
            .as_str()
            .expect("binary entryId")
            .to_owned();
        let bin_snap = call_tool_sync(
            &state,
            14,
            "get_history_snapshot",
            json!({ "entryId": bin_entry_id }),
        );
        assert_eq!(bin_snap["result"]["isError"], json!(false));
        assert_eq!(
            bin_snap["result"]["structuredContent"]["isUtf8"],
            json!(false)
        );
        assert_eq!(
            bin_snap["result"]["structuredContent"]["bytesBase64"],
            json!("AP8C")
        );

        let mut plugins_res_params = JsonMap::new();
        plugins_res_params.insert("uri".to_owned(), json!("stratomicon://plugins"));
        let plugins_resource = call_mcp_sync(&state, 15, "resources/read", plugins_res_params);
        let plugins_resource_text = plugins_resource["result"]["contents"][0]["text"]
            .as_str()
            .expect("plugins resource text");
        let plugins_resource_bytes = plugins_resource_text.len();
        let schema_parsed: Value =
            serde_json::from_str(schema_resource_text).expect("parse compact schema resource");
        let plugins_parsed: Value =
            serde_json::from_str(plugins_resource_text).expect("parse compact plugins resource");
        assert_no_null_or_empty_array_values(&schema_parsed, "stratomicon://schema");
        assert_no_null_or_empty_array_values(&plugins_parsed, "stratomicon://plugins");

        // T1-T5: Byte-budget regression guards against MCP token bloat.
        // Compact schema resource covers all 8 bundled Core block rules (6 app-docs + image + mermaid_diagram).
        assert!(
            tools_list_bytes < 21_000,
            "expected compact tools/list (< 21000 bytes), got {tools_list_bytes}"
        );
        assert!(
            schema_resource_bytes < 12_500,
            "expected compact stratomicon://schema (< 12500 bytes), got {schema_resource_bytes}"
        );
        assert!(
            plugins_resource_bytes < 9_500,
            "expected compact stratomicon://plugins (< 9500 bytes), got {plugins_resource_bytes}"
        );
        assert!(
            get_schema_bytes < 12_500,
            "expected compact get_active_schema (< 12500 bytes), got {get_schema_bytes}"
        );
        assert!(
            get_entity_bytes < 7_500,
            "expected compact get_entity (< 7500 bytes), got {get_entity_bytes}"
        );
        assert!(
            open_vault_bytes < 1_500,
            "expected compact open_vault (< 1500 bytes), got {open_vault_bytes}"
        );
        assert!(
            get_config_bytes < 2_000,
            "expected compact get_config (< 2000 bytes), got {get_config_bytes}"
        );

        let _ = fs::remove_dir_all(&vault_dir);
    }

    #[test]
    fn mcp_tools_reject_unknown_argument_keys_fail_closed() {
        let vault_dir = unique_temp_vault("b3-deny-unknown");
        let state = ServerState::new(RuntimeMode::LocalVault);
        state
            .configure_core_plugins_dir(&core_plugins_dir())
            .expect("core plugins");
        let _ = state
            .open_vault(Some(vault_dir.to_str().expect("utf8")), true)
            .expect("open seeded vault");

        let cases = [
            (
                "open_vault",
                json!({ "raw_path": vault_dir.to_str().expect("utf8") }),
            ),
            ("list_vault_files", json!({ "folder_prefix": "projects" })),
            ("list_entities", json!({ "search_query": "Welcome" })),
            ("repair_index", json!({ "force_rebuild": true })),
            (
                "list_document_history",
                json!({ "entity_id": "4wElC0mE1a" }),
            ),
            ("query_vault", json!({ "select_fields": ["status"] })),
            ("query_vault", json!({ "pagination": { "page_size": 10 } })),
            (
                "get_entity",
                json!({ "entityId": "4wElC0mE1a", "extra": true }),
            ),
            (
                "update_block",
                json!({
                    "entityId": "4wElC0mE1a",
                    "blockId": "b1",
                    "expectedRevision": format!("sha256:{}", "0".repeat(64)),
                    "changes": { "unexpected": [] }
                }),
            ),
        ];

        for (index, (tool_name, args)) in cases.into_iter().enumerate() {
            let reply = call_tool_sync(
                &state,
                i64::try_from(index + 1).expect("id"),
                tool_name,
                args,
            );
            assert_eq!(
                reply["result"]["isError"],
                json!(true),
                "tool `{tool_name}` must reject unknown argument keys"
            );
            assert_eq!(
                reply["result"]["structuredContent"]["code"],
                json!("invalid_tool_arguments"),
                "tool `{tool_name}` must report invalid_tool_arguments, got {reply}"
            );
        }

        let _ = fs::remove_dir_all(&vault_dir);
    }

    /// Holds a `CoreApi` mutex on a dedicated OS thread so async tests never hold a `MutexGuard` across `.await`.
    struct ExternalMutexHold {
        release_tx: Option<std::sync::mpsc::Sender<()>>,
        handle: Option<std::thread::JoinHandle<()>>,
    }

    impl ExternalMutexHold {
        fn acquire(shared_core: &Arc<Mutex<CoreApi>>) -> Self {
            let (locked_tx, locked_rx) = std::sync::mpsc::channel();
            let (release_tx, release_rx) = std::sync::mpsc::channel();
            let mutex = Arc::clone(shared_core);
            let handle = std::thread::spawn(move || {
                let guard = mutex.lock().expect("hold CoreApi mutex");
                let _ = locked_tx.send(());
                let _ = release_rx.recv();
                drop(guard);
            });
            locked_rx.recv().expect("mutex acquired");
            Self {
                release_tx: Some(release_tx),
                handle: Some(handle),
            }
        }
    }

    impl Drop for ExternalMutexHold {
        fn drop(&mut self) {
            if let Some(tx) = self.release_tx.take() {
                let _ = tx.send(());
            }
            if let Some(handle) = self.handle.take() {
                let _ = handle.join();
            }
        }
    }

    #[tokio::test]
    async fn mcp_static_methods_and_enabled_gate_run_lock_free_while_core_mutex_is_held() {
        let shared_core = Arc::new(Mutex::new(CoreApi::new(RuntimeMode::LocalVault)));
        let state = ServerState::from_shared_core_with_mode(
            Arc::clone(&shared_core),
            ServerHostMode::Standalone,
        );
        let router = build_router(state.clone());

        // Hold CoreApi mutex across all static MCP HTTP requests and notifications.
        let held_guard = ExternalMutexHold::acquire(&shared_core);

        for method in [
            "server/discover",
            "tools/list",
            "prompts/list",
            "resources/templates/list",
        ] {
            let req = mcp_request(1, method, JsonMap::new());
            let response = tokio::time::timeout(
                Duration::from_millis(500),
                post_mcp_http(&router, &req, method, None),
            )
            .await;
            assert!(
                response.is_ok(),
                "static MCP method `{method}` blocked on CoreApi mutex"
            );
            let (status, bytes) = response.expect("timeout asserted");
            assert_eq!(status, StatusCode::OK, "method `{method}`");
            let parsed: Value = serde_json::from_slice(&bytes).expect("valid JSON response");
            assert_eq!(parsed["result"]["resultType"], json!("complete"));
            assert_eq!(parsed["result"]["cacheScope"], json!("public"));
        }

        for unknown_method in ["initialize", "ping"] {
            let req = mcp_request(2, unknown_method, JsonMap::new());
            let response = tokio::time::timeout(
                Duration::from_millis(500),
                post_mcp_http(&router, &req, unknown_method, None),
            )
            .await;
            assert!(
                response.is_ok(),
                "method `{unknown_method}` blocked on CoreApi mutex"
            );
            let (status, bytes) = response.expect("timeout asserted");
            assert_eq!(status, StatusCode::NOT_FOUND, "method `{unknown_method}`");
            let parsed: Value = serde_json::from_slice(&bytes).expect("valid JSON error");
            assert_eq!(parsed["error"]["code"], json!(-32601));
        }

        let notif = json!({ "jsonrpc": "2.0", "method": "notifications/cancelled" });
        let (notif_status, _) = tokio::time::timeout(
            Duration::from_millis(500),
            post_mcp_http(&router, &notif, "notifications/cancelled", None),
        )
        .await
        .expect("notification must not block on CoreApi mutex");
        assert_eq!(notif_status, StatusCode::ACCEPTED);

        drop(held_guard);

        // Disable mcp_enabled, re-hold mutex, and verify lock-free 404 on POST and GET /mcp.
        state
            .core()
            .set_config_option(
                ConfigScopeDto {
                    kind: "module".to_owned(),
                    name: "server".to_owned(),
                },
                "mcp_enabled",
                &json!(false),
            )
            .expect("disable mcp_enabled");

        let held_again = ExternalMutexHold::acquire(&shared_core);
        let discover = mcp_request(3, "server/discover", JsonMap::new());
        let (disabled_post_status, _) = tokio::time::timeout(
            Duration::from_millis(500),
            post_mcp_http(&router, &discover, "server/discover", None),
        )
        .await
        .expect("disabled POST /mcp must not block on CoreApi mutex");
        assert_eq!(disabled_post_status, StatusCode::NOT_FOUND);

        let get_req = Request::builder()
            .method(Method::GET)
            .uri("/mcp")
            .header(header::HOST, "127.0.0.1:3847")
            .body(Body::empty())
            .expect("GET /mcp");
        let disabled_get_resp =
            tokio::time::timeout(Duration::from_millis(500), router.clone().oneshot(get_req))
                .await
                .expect("disabled GET /mcp must not block on CoreApi mutex")
                .expect("oneshot");
        assert_eq!(disabled_get_resp.status(), StatusCode::NOT_FOUND);
        drop(held_again);
    }

    #[test]
    fn standalone_server_state_vault_lifecycle_records_core_bridge_telemetry() {
        let vault_dir = unique_temp_vault("telemetry-bridge");
        let state = ServerState::new(RuntimeMode::LocalVault);
        let _ = state.core().reset_lock_telemetry();

        let vault_str = vault_dir.to_str().expect("utf8 path");
        let _ = state.set_vault_path(vault_str).expect("set vault path");
        let _ = state
            .open_vault(Some(vault_str), false)
            .expect("open vault");
        let _ = state.close_vault().expect("close vault");

        let telemetry = state.core().lock_telemetry_snapshot();
        for op in ["set_vault_path", "open_vault", "close_vault"] {
            assert!(
                telemetry
                    .operations
                    .iter()
                    .any(|entry| entry.operation == op),
                "expected CoreBridge telemetry entry for `{op}`, got: {telemetry:?}"
            );
        }

        let _ = fs::remove_dir_all(&vault_dir);
    }
}
