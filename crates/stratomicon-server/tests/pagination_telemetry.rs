// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Integration tests verifying paginated HTTP/MCP endpoints and `CoreBridge` lock telemetry
//! diagnostic endpoints on `stratomicon-server`.

#![forbid(unsafe_code)]

#[cfg(test)]
mod tests {
    use std::fs;
    use std::path::PathBuf;
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::time::{SystemTime, UNIX_EPOCH};

    use axum::body::Body;
    use axum::http::{header, Method, Request, StatusCode};
    use axum::Router;
    use http_body_util::BodyExt;
    use serde_json::{json, Value};
    use stratomicon_core::RuntimeMode;
    use stratomicon_server::{build_router, ServerState, MCP_PROTOCOL_VERSION};
    use tower::ServiceExt;

    static TEST_VAULT_SEQUENCE: AtomicU64 = AtomicU64::new(0);

    fn unique_temp_vault(label: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_or(0, |duration| duration.as_nanos());
        let sequence = TEST_VAULT_SEQUENCE.fetch_add(1, Ordering::Relaxed);
        std::env::temp_dir().join(format!(
            "stratomicon-server-page-tel-{label}-{}-{nanos}-{sequence}",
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

    async fn send_mcp_tool(
        router: &Router,
        id: i64,
        tool_name: &str,
        arguments: Value,
    ) -> (StatusCode, Value) {
        let payload = json!({
            "jsonrpc": "2.0",
            "id": id,
            "method": "tools/call",
            "params": {
                "_meta": {
                    "io.modelcontextprotocol/protocolVersion": MCP_PROTOCOL_VERSION,
                    "io.modelcontextprotocol/clientCapabilities": {},
                    "io.modelcontextprotocol/clientInfo": {
                        "name": "stratomicon-test-client",
                        "version": "1.0.0"
                    }
                },
                "name": tool_name,
                "arguments": arguments
            }
        });
        let request = Request::builder()
            .method(Method::POST)
            .uri("/mcp")
            .header(header::HOST, "127.0.0.1:3847")
            .header(header::CONTENT_TYPE, "application/json")
            .header(header::ACCEPT, "application/json, text/event-stream")
            .header("mcp-protocol-version", MCP_PROTOCOL_VERSION)
            .header("mcp-method", "tools/call")
            .header("mcp-name", tool_name)
            .body(Body::from(payload.to_string()))
            .expect("MCP request must build");
        let response = router
            .clone()
            .oneshot(request)
            .await
            .expect("router oneshot must not error");
        let status = response.status();
        let bytes = response
            .into_body()
            .collect()
            .await
            .expect("body must collect")
            .to_bytes();
        let parsed: Value = serde_json::from_slice(&bytes).expect("response must be valid JSON");
        (status, parsed)
    }

    async fn send_json(
        router: &Router,
        method: Method,
        uri: &str,
        body: Option<Value>,
    ) -> (StatusCode, Value) {
        let mut builder = Request::builder().method(method).uri(uri);
        builder = builder.header(header::HOST, "127.0.0.1:3847");
        let request = match body {
            Some(payload) => builder
                .header(header::CONTENT_TYPE, "application/json")
                .body(Body::from(payload.to_string()))
                .expect("JSON request must build"),
            None => builder
                .body(Body::empty())
                .expect("empty request must build"),
        };
        let response = router
            .clone()
            .oneshot(request)
            .await
            .expect("router oneshot must not error");
        let status = response.status();
        let bytes = response
            .into_body()
            .collect()
            .await
            .expect("body must collect")
            .to_bytes();
        let parsed: Value = if bytes.is_empty() {
            Value::Null
        } else {
            serde_json::from_slice(&bytes).expect("response must be valid JSON")
        };
        (status, parsed)
    }

    #[tokio::test]
    async fn http_and_mcp_pagination_and_lock_telemetry_endpoints_work_end_to_end() {
        let vault_dir = unique_temp_vault("http-mcp");
        let state = ServerState::new(RuntimeMode::LocalVault);
        state
            .configure_core_plugins_dir(&core_plugins_dir())
            .expect("configure core plugins");
        state
            .open_vault(Some(vault_dir.to_str().expect("utf8 path")), true)
            .expect("open seeded vault");

        let router = build_router(state);

        // HTTP POST /api/entities/page
        let (status, page1) = send_json(
            &router,
            Method::POST,
            "/api/entities/page",
            Some(json!({ "filter": { "limit": 2, "offset": 0 } })),
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(page1["totalCount"], 6);
        assert_eq!(page1["items"].as_array().expect("items array").len(), 2);
        assert_eq!(page1["hasMore"], true);
        let next_cursor = page1["nextCursor"]
            .as_str()
            .expect("nextCursor must be string")
            .to_owned();

        let (status, page2) = send_json(
            &router,
            Method::POST,
            "/api/entities/page",
            Some(json!({ "filter": { "limit": 2, "cursor": next_cursor } })),
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(page2["offset"], 2);
        assert_eq!(page2["items"].as_array().expect("items array").len(), 2);
        assert_eq!(page2["hasMore"], true);

        // Invalid cursor maps to HTTP 400.
        let (status, bad_cursor_err) = send_json(
            &router,
            Method::POST,
            "/api/entities/page",
            Some(json!({ "filter": { "cursor": "corrupt" } })),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
        assert_eq!(bad_cursor_err["code"], "invalid_identifier");

        // HTTP POST /api/files/page with folderPrefix and recursive=false
        let (status, files_page) = send_json(
        &router,
        Method::POST,
        "/api/files/page",
        Some(json!({ "filter": { "folderPrefix": "projects", "recursive": false, "limit": 10 } })),
    )
    .await;
        assert_eq!(status, StatusCode::OK);
        assert!(
            files_page["totalCount"].as_u64().unwrap_or(0) >= 1,
            "seeded projects folder should contain at least one file"
        );

        // MCP list_entities with pagination metadata
        let (status, mcp_entities_resp) = send_mcp_tool(
            &router,
            1,
            "list_entities",
            json!({ "limit": 3, "offset": 0 }),
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        let mcp_entities = &mcp_entities_resp["result"]["structuredContent"];
        assert_eq!(mcp_entities["totalCount"], 6);
        assert_eq!(mcp_entities["hasMore"], true);
        assert_eq!(mcp_entities["nextOffset"], 3);
        assert_eq!(
            mcp_entities["entities"]
                .as_array()
                .expect("mcp entities")
                .len(),
            3
        );

        // MCP list_vault_files backward-compatible full call and paginated call
        let (status, mcp_files_full_resp) =
            send_mcp_tool(&router, 2, "list_vault_files", json!({})).await;
        assert_eq!(status, StatusCode::OK);
        let mcp_files_full = &mcp_files_full_resp["result"]["structuredContent"];
        assert_eq!(mcp_files_full["hasMore"], false);
        assert!(mcp_files_full["totalCount"].as_u64().unwrap_or(0) >= 6);

        let (status, mcp_files_paged_resp) = send_mcp_tool(
            &router,
            3,
            "list_vault_files",
            json!({ "limit": 2, "offset": 0 }),
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        let mcp_files_paged = &mcp_files_paged_resp["result"]["structuredContent"];
        assert_eq!(mcp_files_paged["hasMore"], true);
        assert_eq!(
            mcp_files_paged["files"]
                .as_array()
                .expect("mcp files")
                .len(),
            2
        );

        // Lock telemetry diagnostic endpoint reports recorded reads and resets cleanly.
        let (status, telemetry) = send_json(
            &router,
            Method::GET,
            "/api/diagnostics/lock-telemetry",
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        assert!(
            telemetry["overall"]["count"].as_u64().unwrap_or(0) >= 4,
            "expected recorded lock acquisitions in telemetry: {telemetry}"
        );
        assert!(
            telemetry["reads"]["count"].as_u64().unwrap_or(0) >= 4,
            "expected read lock acquisitions in telemetry: {telemetry}"
        );

        let (status, reset_telemetry) = send_json(
            &router,
            Method::POST,
            "/api/diagnostics/lock-telemetry/reset",
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(reset_telemetry["overall"]["count"], 0);
        assert_eq!(reset_telemetry["reads"]["count"], 0);
        assert_eq!(reset_telemetry["writes"]["count"], 0);

        let _ = fs::remove_dir_all(&vault_dir);
    }
}
