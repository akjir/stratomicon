// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! End-to-end HTTP REST and MCP `2026-07-28` transport tests for local version history:
//! - MCP capture with `origin = "mcp"` and `changeGroupId`, `list_document_history`,
//!   `get_history_snapshot`, and OCC-protected `restore_document_version`.
//! - Security boundary verifying destructive `purge_document_history` and `purge_vault_history`
//!   are strictly excluded from MCP while available over authenticated host HTTP routes.

#![forbid(unsafe_code)]

#[cfg(test)]
mod tests {
    use std::fs;
    use std::path::{Path, PathBuf};
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::time::{SystemTime, UNIX_EPOCH};

    use axum::body::Body;
    use axum::http::{header, Method, Request, StatusCode};
    use http_body_util::BodyExt;
    use serde_json::{json, Map as JsonMap, Value};
    use stratomicon_core::RuntimeMode;
    use stratomicon_server::{
        build_router, handle_mcp_value, McpOutcome, ServerState, MCP_PROTOCOL_VERSION,
    };
    use tower::ServiceExt;

    static TEST_VAULT_SEQUENCE: AtomicU64 = AtomicU64::new(0);

    fn unique_temp_vault(label: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_or(0, |duration| duration.as_nanos());
        let sequence = TEST_VAULT_SEQUENCE.fetch_add(1, Ordering::Relaxed);
        std::env::temp_dir().join(format!(
            "stratomicon-server-history-{label}-{}-{nanos}-{sequence}",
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

    fn mcp_meta() -> Value {
        json!({
            "io.modelcontextprotocol/protocolVersion": MCP_PROTOCOL_VERSION,
            "io.modelcontextprotocol/clientCapabilities": {},
            "io.modelcontextprotocol/clientInfo": {
                "name": "stratomicon-history-test",
                "version": "1.0.0"
            }
        })
    }

    fn call_mcp_method(state: &ServerState, id: i64, method: &str, params: &Value) -> Value {
        let request = json!({
            "jsonrpc": "2.0",
            "id": id,
            "method": method,
            "params": params
        });
        let payload = match handle_mcp_value(state, request) {
            McpOutcome::Response { payload, .. } => Some(payload),
            McpOutcome::NoResponse => None,
        };
        assert!(
            payload.is_some(),
            "expected response for MCP method `{method}`"
        );
        payload.expect("expected response for MCP method")
    }

    fn call_mcp_tool(state: &ServerState, id: i64, name: &str, arguments: Value) -> Value {
        let mut params = JsonMap::new();
        params.insert("_meta".to_owned(), mcp_meta());
        params.insert("name".to_owned(), json!(name));
        params.insert("arguments".to_owned(), arguments);
        call_mcp_method(state, id, "tools/call", &Value::Object(params))
    }

    fn open_state(vault_dir: &Path) -> ServerState {
        let state = ServerState::new(RuntimeMode::LocalVault);
        state
            .configure_core_plugins_dir(&core_plugins_dir())
            .expect("configure core plugins");
        state
            .open_vault(Some(vault_dir.to_str().expect("utf8 path")), false)
            .expect("open vault");
        state
    }

    async fn post_json(app: &axum::Router, uri: &str, body: Value) -> (StatusCode, Value) {
        let request = Request::builder()
            .method(Method::POST)
            .uri(uri)
            .header(header::HOST, "127.0.0.1:3847")
            .header(header::CONTENT_TYPE, "application/json")
            .body(Body::from(body.to_string()))
            .expect("build request");
        let response = app.clone().oneshot(request).await.expect("send request");
        let status = response.status();
        let bytes = response
            .into_body()
            .collect()
            .await
            .expect("read body")
            .to_bytes();
        let parsed = serde_json::from_slice(&bytes).expect("parse json response");
        (status, parsed)
    }

    #[tokio::test]
    async fn mcp_and_http_history_flow_enforces_occ_and_excludes_destructive_purge_from_mcp() {
        let vault_dir = unique_temp_vault("mcp-http");
        fs::create_dir_all(&vault_dir).expect("create vault dir");
        let state = open_state(&vault_dir);

        // 1. Verify MCP tools/list exposes read + OCC restore tools and strictly omits purge tools.
        let list_tools_resp =
            call_mcp_method(&state, 1, "tools/list", &json!({ "_meta": mcp_meta() }));
        let tools = list_tools_resp["result"]["tools"]
            .as_array()
            .expect("tools array");
        let tool_names: Vec<&str> = tools
            .iter()
            .filter_map(|tool| tool["name"].as_str())
            .collect();
        assert!(tool_names.contains(&"list_document_history"));
        assert!(tool_names.contains(&"get_history_snapshot"));
        assert!(tool_names.contains(&"restore_document_version"));
        assert!(
            !tool_names.contains(&"purge_document_history"),
            "destructive purge_document_history must not be exposed via MCP"
        );
        assert!(
            !tool_names.contains(&"purge_vault_history"),
            "destructive purge_vault_history must not be exposed via MCP"
        );

        // Calling either purge tool directly via MCP must fail with JSON-RPC -32602.
        for forbidden in ["purge_document_history", "purge_vault_history"] {
            let resp = call_mcp_tool(&state, 2, forbidden, json!({}));
            assert_eq!(resp["error"]["code"], json!(-32602));
        }

        // 2. Create entity, start MCP change group, edit via MCP append_block, finish group.
        let created = call_mcp_tool(
            &state,
            3,
            "create_entity",
            json!({
                "directive": "document",
                "title": "AgentNote",
                "fields": [{
                    "name": "doc_spec",
                    "arguments": [{ "kind": "bare", "value": "0.1.0" }]
                }],
                "blocks": []
            }),
        );
        let entity_id = created["result"]["structuredContent"]["file"]["entity"]["id"]
            .as_str()
            .expect("entity id")
            .to_owned();
        let rev1 = created["result"]["structuredContent"]["revision"]
            .as_str()
            .expect("rev1")
            .to_owned();
        let raw1 = created["result"]["structuredContent"]["rawNom"]
            .as_str()
            .expect("raw1")
            .to_owned();

        let group = call_mcp_tool(
            &state,
            4,
            "begin_change_group",
            json!({ "title": "MCP batch" }),
        );
        let group_id = group["result"]["structuredContent"]["changeGroupId"]
            .as_str()
            .expect("group id")
            .to_owned();

        let appended = call_mcp_tool(
            &state,
            5,
            "append_block",
            json!({
                "entityId": entity_id,
                "expectedRevision": rev1,
                "changeGroupId": group_id,
                "block": {
                    "directive": "text",
                    "children": [{
                        "kind": "field",
                        "name": "body",
                        "arguments": [{ "kind": "quoted", "value": "AI generated line" }]
                    }]
                }
            }),
        );
        assert_eq!(appended["result"]["isError"], json!(false));
        let rev2 = appended["result"]["structuredContent"]["revision"]
            .as_str()
            .expect("rev2")
            .to_owned();

        let _ = call_mcp_tool(
            &state,
            6,
            "finish_change_group",
            json!({ "changeGroupId": group_id }),
        );

        // 3. Inspect via MCP list_document_history and get_history_snapshot.
        let listed = call_mcp_tool(
            &state,
            7,
            "list_document_history",
            json!({ "changeGroupId": group_id }),
        );
        assert_eq!(listed["result"]["isError"], json!(false));
        let entries = listed["result"]["structuredContent"]["entries"]
            .as_array()
            .expect("entries");
        assert_eq!(entries.len(), 1);
        assert_eq!(entries[0]["origin"], json!("mcp"));
        assert_eq!(entries[0]["changeGroupId"], json!(group_id));
        let entry_id = entries[0]["entryId"].as_str().expect("entryId").to_owned();

        let snap = call_mcp_tool(
            &state,
            8,
            "get_history_snapshot",
            json!({ "entryId": entry_id }),
        );
        assert_eq!(snap["result"]["isError"], json!(false));
        assert_eq!(snap["result"]["structuredContent"]["isUtf8"], json!(true));
        assert_eq!(snap["result"]["structuredContent"]["content"], json!(raw1));

        // 4. Stale OCC restore via MCP fails with revision_conflict; valid OCC restore succeeds.
        let stale_restore = call_mcp_tool(
            &state,
            9,
            "restore_document_version",
            json!({ "entryId": entry_id, "expectedRevision": rev1 }),
        );
        assert_eq!(stale_restore["result"]["isError"], json!(true));
        assert_eq!(
            stale_restore["result"]["structuredContent"]["code"],
            json!("revision_conflict")
        );

        let restored = call_mcp_tool(
            &state,
            10,
            "restore_document_version",
            json!({ "entryId": entry_id, "expectedRevision": rev2 }),
        );
        assert_eq!(restored["result"]["isError"], json!(false));
        assert_eq!(
            restored["result"]["structuredContent"]["revision"],
            json!(rev1)
        );
        assert!(restored["result"]["structuredContent"]["backupEntryId"].is_string());

        // 5. Verify HTTP REST routes including purge-document and purge-vault.
        let app = build_router(state);
        let (status, http_list) = post_json(
            &app,
            "/api/history/list",
            json!({ "request": { "entityId": entity_id } }),
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(http_list["totalCount"], json!(2));

        let (status, http_snap) = post_json(
            &app,
            "/api/history/snapshot",
            json!({ "entryId": entry_id }),
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(http_snap["content"], json!(raw1));

        let (status, http_purge_doc) = post_json(
            &app,
            "/api/history/purge-document",
            json!({ "request": { "entityId": entity_id } }),
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(http_purge_doc["deletedEntries"], json!(2));

        let (status, http_purge_vault) =
            post_json(&app, "/api/history/purge-vault", json!({})).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(http_purge_vault["deletedEntries"], json!(0));

        let _ = fs::remove_dir_all(&vault_dir);
    }

    #[tokio::test]
    async fn http_history_list_accepts_null_request_and_empty_body_for_tauri_parity() {
        let vault_dir = unique_temp_vault("null-empty-list");
        fs::create_dir_all(&vault_dir).expect("create vault dir");
        let state = open_state(&vault_dir);
        let app = build_router(state);

        let (null_status, null_body) =
            post_json(&app, "/api/history/list", json!({ "request": null })).await;
        assert_eq!(
            null_status,
            StatusCode::OK,
            "POST /api/history/list with explicit null request must match Tauri IPC parity: {null_body}"
        );
        assert_eq!(null_body["totalCount"], json!(0));

        let empty_request = Request::builder()
            .method(Method::POST)
            .uri("/api/history/list")
            .header(header::HOST, "127.0.0.1:3847")
            .body(Body::empty())
            .expect("build empty history list request");
        let empty_response = app
            .clone()
            .oneshot(empty_request)
            .await
            .expect("send empty history list request");
        assert_eq!(
            empty_response.status(),
            StatusCode::OK,
            "POST /api/history/list with empty body must default like sibling list routes"
        );
        let empty_bytes = empty_response
            .into_body()
            .collect()
            .await
            .expect("read body")
            .to_bytes();
        let empty_body: Value = serde_json::from_slice(&empty_bytes).expect("parse json");
        assert_eq!(empty_body["totalCount"], json!(0));

        let _ = fs::remove_dir_all(&vault_dir);
    }
}
