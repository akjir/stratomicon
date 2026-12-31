// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! End-to-end HTTP (`POST /api/query`) and MCP (`tools/call` `query_vault`) parity,
//! security, pagination, and degraded-index integration tests.

#![forbid(unsafe_code)]

#[cfg(test)]
mod tests {
    use std::fs;
    use std::path::{Path, PathBuf};
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::time::{SystemTime, UNIX_EPOCH};

    use axum::body::Body;
    use axum::http::{header, Method, Request, StatusCode};
    use axum::Router;
    use http_body_util::BodyExt;
    use serde_json::{json, Map as JsonMap, Value};
    use stratomicon_core::RuntimeMode;
    use stratomicon_server::{build_router, ServerState, MCP_PROTOCOL_VERSION};
    use tower::ServiceExt;

    const ACME_PLUGIN_MANIFEST: &str = r#"NOM 1.0.0

plugin 9aCmEpLg02 2026-12-01T00:00:00Z {
    plugin_spec 0.5.0
    id acme
    name "Acme HTTP"
    version 0.1.0
    description "Test external ruleset plugin for HTTP and MCP query parity."
    origin external

    ruleset_file rs-acme 2026-12-01T00:00:00Z {
        path "rulesets/acme.nom"
    }
}
"#;

    const ACME_RULESET_NOM: &str = r"NOM 1.0.0

ruleset 9aCmErUl02 2026-12-01T00:00:00Z {
    ruleset_spec 0.5.0
    version 0.1.0
    namespace acme

    entity_rule ent-task 2026-12-01T00:00:00Z {
        directive acme::task
        blocks open

        field status {
            name status
            cardinality 1 1
            arg 1 {
                type enum
                values open done
            }
        }

        field assignee {
            name assignee
            cardinality 1 1
            arg 1 {
                type string
            }
        }

        field due-date {
            name due_date
            cardinality 0 1
            arg 1 {
                type date
            }
        }
    }
}
";

    static TEST_VAULT_SEQUENCE: AtomicU64 = AtomicU64::new(0);

    fn unique_temp_vault(label: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_or(0, |duration| duration.as_nanos());
        let sequence = TEST_VAULT_SEQUENCE.fetch_add(1, Ordering::Relaxed);
        std::env::temp_dir().join(format!(
            "stratomicon-server-query-{label}-{}-{nanos}-{sequence}",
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

    fn write_file(root: &Path, relative_path: &str, content: &str) {
        let full = root.join(relative_path);
        if let Some(parent) = full.parent() {
            fs::create_dir_all(parent).expect("create parent dirs");
        }
        fs::write(full, content).expect("write fixture");
    }

    fn seed_transport_vault(vault_dir: &Path) {
        let plugin_dir = vault_dir.join(".stratomicon").join("plugins").join("acme");
        fs::create_dir_all(plugin_dir.join("rulesets")).expect("plugin dirs");
        fs::write(plugin_dir.join("plugin.nom"), ACME_PLUGIN_MANIFEST).expect("plugin.nom");
        fs::write(
            plugin_dir.join("rulesets").join("acme.nom"),
            ACME_RULESET_NOM,
        )
        .expect("acme.nom");

        write_file(
            vault_dir,
            "docs/Index.nom",
            r#"NOM 1.0.0

document 4hTpDoC001 2026-12-05T10:00:00Z {
    doc_spec 0.1.0
    text t1 2026-12-05T10:00:00Z {
        body "Links to [[4hTpDoC002|Linked]]"
    }
}
"#,
        );
        write_file(
            vault_dir,
            "docs/Linked.nom",
            r#"NOM 1.0.0

document 4hTpDoC002 2026-12-18T12:00:00Z {
    doc_spec 0.1.0
    text t2 2026-12-18T12:00:00Z {
        body "Recent block update."
    }
}
"#,
        );
        write_file(
            vault_dir,
            "tasks/TaskOne.nom",
            r#"NOM 1.0.0

acme::task 4hTpTsK001 2026-12-10T10:00:00Z {
    status open
    assignee "alice"
    due_date 2026-12-20
}
"#,
        );
        write_file(
            vault_dir,
            "tasks/TaskTwo.nom",
            r#"NOM 1.0.0

acme::task 4hTpTsK002 2026-12-12T10:00:00Z {
    status open
    assignee "alice"
    due_date 2026-12-15
}
"#,
        );
        write_file(
            vault_dir,
            "tasks/BrokenTask.nom",
            r"NOM 1.0.0

acme::task 4hTpTsK003 2026-12-13T10:00:00Z {
    status open
}
",
        );
    }

    fn build_open_state(label: &str) -> (PathBuf, ServerState, Router) {
        let vault_dir = unique_temp_vault(label);
        fs::create_dir_all(&vault_dir).expect("create vault dir");
        seed_transport_vault(&vault_dir);

        let state = ServerState::new(RuntimeMode::LocalVault);
        state
            .configure_core_plugins_dir(&core_plugins_dir())
            .expect("load core plugins");
        let vault_str = vault_dir.to_str().expect("utf8 vault path");
        let _ = state
            .open_vault(Some(vault_str), false)
            .expect("open vault");
        let _ = state
            .core()
            .set_allow_external_plugins(true)
            .expect("allow external");
        let _ = state
            .core()
            .set_plugin_enabled("acme", true)
            .expect("enable plugin");
        let _ = state.core().rebuild_index().expect("rebuild index");
        let router = build_router(state.clone());
        (vault_dir, state, router)
    }

    async fn post_http_query(router: &Router, body: &Value) -> (StatusCode, Value) {
        let request = Request::builder()
            .method(Method::POST)
            .uri("/api/query")
            .header(header::HOST, "127.0.0.1:4789")
            .header(header::CONTENT_TYPE, "application/json")
            .header(header::ACCEPT, "application/json")
            .body(Body::from(body.to_string()))
            .expect("build HTTP query request");
        let response = router
            .clone()
            .oneshot(request)
            .await
            .expect("router oneshot");
        let status = response.status();
        let bytes = response
            .into_body()
            .collect()
            .await
            .expect("collect body")
            .to_bytes();
        let json: Value = serde_json::from_slice(&bytes).expect("parse JSON response");
        (status, json)
    }

    async fn post_mcp_query(router: &Router, arguments: Value) -> (StatusCode, Value) {
        let mut params = JsonMap::new();
        params.insert("name".to_owned(), json!("query_vault"));
        params.insert("arguments".to_owned(), arguments);
        params.insert(
            "_meta".to_owned(),
            json!({
                "io.modelcontextprotocol/protocolVersion": MCP_PROTOCOL_VERSION,
                "io.modelcontextprotocol/clientCapabilities": {},
                "io.modelcontextprotocol/clientInfo": {
                    "name": "query-parity-test",
                    "version": "1.0.0"
                }
            }),
        );
        let payload = json!({
            "jsonrpc": "2.0",
            "id": 1,
            "method": "tools/call",
            "params": params
        });
        let request = Request::builder()
            .method(Method::POST)
            .uri("/mcp")
            .header(header::HOST, "127.0.0.1:4789")
            .header(header::CONTENT_TYPE, "application/json")
            .header(header::ACCEPT, "application/json, text/event-stream")
            .header("mcp-protocol-version", MCP_PROTOCOL_VERSION)
            .header("mcp-method", "tools/call")
            .header("mcp-name", "query_vault")
            .body(Body::from(payload.to_string()))
            .expect("build MCP query request");
        let response = router
            .clone()
            .oneshot(request)
            .await
            .expect("router oneshot");
        let status = response.status();
        let bytes = response
            .into_body()
            .collect()
            .await
            .expect("collect MCP body")
            .to_bytes();
        let json: Value = serde_json::from_slice(&bytes).expect("parse MCP JSON response");
        (status, json)
    }

    #[tokio::test]
    async fn http_and_mcp_query_vault_return_identical_results_across_use_cases() {
        let (vault_dir, _state, router) = build_open_state("parity");

        let queries = vec![
            // Open tasks of alice sorted by due_date with selectFields
            json!({
                "target": "entities",
                "filter": {
                    "kind": "and",
                    "filters": [
                        { "kind": "entity_type", "directive": "acme::task" },
                        { "kind": "field", "field": "status", "op": "eq", "value": "open" },
                        { "kind": "field", "field": "assignee", "op": "eq", "value": "alice" }
                    ]
                },
                "sort": [{ "by": "field", "field": "due_date", "direction": "asc" }],
                "selectFields": ["status", "due_date"],
                "pagination": { "limit": 10, "offset": 0 }
            }),
            // Orphan documents
            json!({
                "target": "entities",
                "filter": {
                    "kind": "and",
                    "filters": [
                        { "kind": "entity_type", "directive": "document" },
                        { "kind": "incoming_link_count", "op": "eq", "value": 0 }
                    ]
                }
            }),
            // Blocks modified since 2026-12-10
            json!({
                "target": "blocks",
                "filter": { "kind": "modified_since", "timestamp": "2026-12-10" },
                "sort": [{ "by": "modified", "direction": "desc" }]
            }),
            // Entities missing required fields
            json!({
                "target": "entities",
                "filter": { "kind": "missing_required_fields", "value": true }
            }),
            // Parameterized SQL injection value returns 0 hits cleanly
            json!({
                "target": "entities",
                "filter": {
                    "kind": "field",
                    "field": "assignee",
                    "op": "eq",
                    "value": "alice' OR '1'='1; DROP TABLE entities;--"
                }
            }),
        ];

        for query in queries {
            let (http_direct_status, http_direct_body) = post_http_query(&router, &query).await;
            assert_eq!(http_direct_status, StatusCode::OK);

            let wrapped = json!({ "query": query });
            let (http_wrapped_status, http_wrapped_body) = post_http_query(&router, &wrapped).await;
            assert_eq!(http_wrapped_status, StatusCode::OK);
            assert_eq!(
                http_direct_body, http_wrapped_body,
                "wrapped and direct HTTP /api/query payloads must return identical results"
            );

            let (mcp_status, mcp_body) = post_mcp_query(&router, query).await;
            assert_eq!(mcp_status, StatusCode::OK);
            assert_eq!(mcp_body["result"]["isError"], json!(false));
            assert_eq!(
                mcp_body["result"]["structuredContent"], http_direct_body,
                "HTTP and MCP query_vault must return identical structured results"
            );
        }

        // Verify expected hits on first query explicitly.
        let (_, tasks_res) = post_http_query(
            &router,
            &json!({
                "target": "entities",
                "filter": {
                    "kind": "and",
                    "filters": [
                        { "kind": "entity_type", "directive": "acme::task" },
                        { "kind": "field", "field": "assignee", "op": "eq", "value": "alice" }
                    ]
                },
                "sort": [{ "by": "field", "field": "due_date", "direction": "asc" }],
                "pagination": { "limit": 1 }
            }),
        )
        .await;
        assert_eq!(tasks_res["totalCount"], json!(2));
        assert_eq!(tasks_res["hasMore"], json!(true));
        assert_eq!(tasks_res["items"][0]["id"], json!("4hTpTsK002"));
        let next_cursor = tasks_res["nextCursor"].as_str().expect("nextCursor");

        // Follow cursor on MCP to fetch page 2.
        let (_, page2_mcp) = post_mcp_query(
            &router,
            json!({
                "target": "entities",
                "filter": {
                    "kind": "and",
                    "filters": [
                        { "kind": "entity_type", "directive": "acme::task" },
                        { "kind": "field", "field": "assignee", "op": "eq", "value": "alice" }
                    ]
                },
                "sort": [{ "by": "field", "field": "due_date", "direction": "asc" }],
                "pagination": { "limit": 1, "cursor": next_cursor }
            }),
        )
        .await;
        assert_eq!(page2_mcp["result"]["isError"], json!(false));
        let page2 = &page2_mcp["result"]["structuredContent"];
        assert_eq!(page2["hasMore"], json!(false));
        assert_eq!(page2["items"][0]["id"], json!("4hTpTsK001"));

        let _ = fs::remove_dir_all(vault_dir);
    }

    #[tokio::test]
    async fn http_and_mcp_map_invalid_query_and_degraded_index_errors_consistently() {
        let (vault_dir, state, router) = build_open_state("errors");

        // 1. Oversized limit and malicious field name -> HTTP 400 invalid_query & MCP isError invalid_query.
        let invalid_queries = vec![
            json!({ "pagination": { "limit": 999 } }),
            json!({
                "filter": {
                    "kind": "field",
                    "field": "status; DROP TABLE entities",
                    "op": "exists"
                }
            }),
        ];
        for invalid in invalid_queries {
            let (http_status, http_err) = post_http_query(&router, &invalid).await;
            assert_eq!(http_status, StatusCode::BAD_REQUEST);
            assert_eq!(http_err["code"], json!("invalid_query"));

            let (mcp_status, mcp_resp) = post_mcp_query(&router, invalid).await;
            assert_eq!(mcp_status, StatusCode::OK);
            assert_eq!(mcp_resp["result"]["isError"], json!(true));
            assert_eq!(
                mcp_resp["result"]["structuredContent"]["code"],
                json!("invalid_query")
            );
        }

        // 2. Degraded index -> HTTP 503 index_degraded & MCP isError index_degraded.
        let db_path = state
            .core()
            .active_vault_db_dir()
            .expect("read active_vault_db_dir")
            .expect("open vault has db dir")
            .join("index.sqlite3");
        let _ = state.close_vault().expect("close vault");
        for suffix in ["", "-wal", "-shm"] {
            let target = PathBuf::from(format!("{}{suffix}", db_path.display()));
            let _ = fs::remove_file(&target);
        }
        fs::create_dir_all(&db_path).expect("block index.sqlite3 with directory");
        let vault_str = vault_dir.to_str().expect("utf8 path");
        let _ = state
            .open_vault(Some(vault_str), false)
            .expect("open degraded vault");

        let valid_query = json!({ "target": "entities" });
        let (http_status, http_err) = post_http_query(&router, &valid_query).await;
        assert_eq!(http_status, StatusCode::SERVICE_UNAVAILABLE);
        assert_eq!(http_err["code"], json!("index_degraded"));

        let (mcp_status, mcp_resp) = post_mcp_query(&router, valid_query).await;
        assert_eq!(mcp_status, StatusCode::OK);
        assert_eq!(mcp_resp["result"]["isError"], json!(true));
        assert_eq!(
            mcp_resp["result"]["structuredContent"]["code"],
            json!("index_degraded")
        );

        let _ = fs::remove_dir_all(vault_dir);
    }

    #[tokio::test]
    async fn http_query_rejects_mixed_wrapped_and_direct_payloads_fail_closed() {
        let (vault_dir, _state, router) = build_open_state("mixed-query");

        let invalid_mixed_payloads = [
            json!({
                "query": { "target": "entities" },
                "filter": { "kind": "entity_type", "directive": "acme::task" },
                "pagination": { "limit": 1 }
            }),
            json!({
                "query": {},
                "pagination": { "limit": 999 }
            }),
            json!({
                "query": null,
                "target": "blocks"
            }),
        ];

        for payload in invalid_mixed_payloads {
            let (status, body) = post_http_query(&router, &payload).await;
            assert_eq!(
                status,
                StatusCode::BAD_REQUEST,
                "mixed wrapped+direct query payload must fail with 400: {payload}"
            );
            assert_eq!(
                body["code"],
                json!("invalid_json_payload"),
                "mixed wrapped+direct query payload must return invalid_json_payload: {payload}"
            );
        }

        // Explicit `{ "query": null }` without sibling keys preserves Tauri IPC Option parity.
        let (null_status, null_body) = post_http_query(&router, &json!({ "query": null })).await;
        assert_eq!(null_status, StatusCode::OK);
        assert_eq!(null_body["target"], json!("entities"));

        let _ = fs::remove_dir_all(vault_dir);
    }

    #[tokio::test]
    async fn http_and_mcp_get_link_graph_return_identical_global_and_local_snapshots() {
        let (vault_dir, _state, router) = build_open_state("link-graph-parity");

        let requests = vec![
            json!({ "selectFields": ["tags"] }),
            json!({ "includeOrphans": false, "maxNodes": 50 }),
            json!({ "centerEntityId": "4hTpDoC001", "maxHops": 2, "selectFields": ["tags"] }),
            json!({ "centerEntityId": "4hTpDoC001", "direction": "outgoing", "maxHops": 2 }),
            json!({ "centerEntityId": "4hTpDoC001", "direction": "incoming", "maxHops": 1 }),
        ];

        for graph_request in requests {
            let direct_req = Request::builder()
                .method(Method::POST)
                .uri("/api/entities/graph")
                .header(header::HOST, "127.0.0.1:4789")
                .header(header::CONTENT_TYPE, "application/json")
                .body(Body::from(graph_request.to_string()))
                .expect("build direct graph request");
            let direct_resp = router
                .clone()
                .oneshot(direct_req)
                .await
                .expect("direct graph oneshot");
            assert_eq!(direct_resp.status(), StatusCode::OK);
            let direct_bytes = direct_resp
                .into_body()
                .collect()
                .await
                .expect("collect direct graph body")
                .to_bytes();
            let direct_json: Value =
                serde_json::from_slice(&direct_bytes).expect("parse direct graph json");

            let wrapped_req = Request::builder()
                .method(Method::POST)
                .uri("/api/entities/graph")
                .header(header::HOST, "127.0.0.1:4789")
                .header(header::CONTENT_TYPE, "application/json")
                .body(Body::from(json!({ "request": graph_request }).to_string()))
                .expect("build wrapped graph request");
            let wrapped_resp = router
                .clone()
                .oneshot(wrapped_req)
                .await
                .expect("wrapped graph oneshot");
            assert_eq!(wrapped_resp.status(), StatusCode::OK);
            let wrapped_bytes = wrapped_resp
                .into_body()
                .collect()
                .await
                .expect("collect wrapped graph body")
                .to_bytes();
            let wrapped_json: Value =
                serde_json::from_slice(&wrapped_bytes).expect("parse wrapped graph json");
            assert_eq!(direct_json, wrapped_json);

            let mcp_payload = json!({
                "jsonrpc": "2.0",
                "id": 91,
                "method": "tools/call",
                "params": {
                    "name": "get_link_graph",
                    "arguments": graph_request,
                    "_meta": {
                        "io.modelcontextprotocol/protocolVersion": MCP_PROTOCOL_VERSION,
                        "io.modelcontextprotocol/clientCapabilities": {},
                        "io.modelcontextprotocol/clientInfo": {
                            "name": "graph-parity-test",
                            "version": "1.0.0"
                        }
                    }
                }
            });
            let mcp_req = Request::builder()
                .method(Method::POST)
                .uri("/mcp")
                .header(header::HOST, "127.0.0.1:4789")
                .header(header::CONTENT_TYPE, "application/json")
                .header(header::ACCEPT, "application/json, text/event-stream")
                .header("mcp-protocol-version", MCP_PROTOCOL_VERSION)
                .header("mcp-method", "tools/call")
                .header("mcp-name", "get_link_graph")
                .body(Body::from(mcp_payload.to_string()))
                .expect("build mcp graph request");
            let mcp_resp = router
                .clone()
                .oneshot(mcp_req)
                .await
                .expect("mcp graph oneshot");
            assert_eq!(mcp_resp.status(), StatusCode::OK);
            let mcp_bytes = mcp_resp
                .into_body()
                .collect()
                .await
                .expect("collect mcp graph body")
                .to_bytes();
            let mcp_json: Value = serde_json::from_slice(&mcp_bytes).expect("parse mcp graph json");
            assert_eq!(mcp_json["result"]["isError"], json!(false));
            assert_eq!(mcp_json["result"]["structuredContent"], direct_json);
            assert!(direct_json["unresolvedLinks"].is_array());
            if let Some(first_node) = direct_json["nodes"].as_array().and_then(|arr| arr.first()) {
                assert!(first_node["modified"].is_string());
                assert!(first_node["validationErrorCount"].is_u64());
                assert!(first_node["validationWarningCount"].is_u64());
            }
        }

        // Invalid direction value must be rejected on both HTTP and MCP.
        let bad_http_req = Request::builder()
            .method(Method::POST)
            .uri("/api/entities/graph")
            .header(header::HOST, "127.0.0.1:4789")
            .header(header::CONTENT_TYPE, "application/json")
            .body(Body::from(
                json!({ "centerEntityId": "4hTpDoC001", "direction": "sideways" }).to_string(),
            ))
            .expect("build bad direction http request");
        let bad_http_resp = router
            .clone()
            .oneshot(bad_http_req)
            .await
            .expect("bad direction http oneshot");
        assert_eq!(bad_http_resp.status(), StatusCode::BAD_REQUEST);

        let bad_mcp_payload = json!({
            "jsonrpc": "2.0",
            "id": 92,
            "method": "tools/call",
            "params": {
                "name": "get_link_graph",
                "arguments": { "centerEntityId": "4hTpDoC001", "direction": "sideways" },
                "_meta": {
                    "io.modelcontextprotocol/protocolVersion": MCP_PROTOCOL_VERSION,
                    "io.modelcontextprotocol/clientCapabilities": {},
                    "io.modelcontextprotocol/clientInfo": {
                        "name": "graph-parity-test",
                        "version": "1.0.0"
                    }
                }
            }
        });
        let bad_mcp_req = Request::builder()
            .method(Method::POST)
            .uri("/mcp")
            .header(header::HOST, "127.0.0.1:4789")
            .header(header::CONTENT_TYPE, "application/json")
            .header(header::ACCEPT, "application/json, text/event-stream")
            .header("mcp-protocol-version", MCP_PROTOCOL_VERSION)
            .header("mcp-method", "tools/call")
            .header("mcp-name", "get_link_graph")
            .body(Body::from(bad_mcp_payload.to_string()))
            .expect("build bad direction mcp request");
        let bad_mcp_resp = router
            .clone()
            .oneshot(bad_mcp_req)
            .await
            .expect("bad direction mcp oneshot");
        assert_eq!(bad_mcp_resp.status(), StatusCode::OK);
        let bad_mcp_bytes = bad_mcp_resp
            .into_body()
            .collect()
            .await
            .expect("collect bad mcp body")
            .to_bytes();
        let bad_mcp_json: Value =
            serde_json::from_slice(&bad_mcp_bytes).expect("parse bad mcp json");
        assert_eq!(bad_mcp_json["result"]["isError"], json!(true));

        let _ = fs::remove_dir_all(vault_dir);
    }

    #[tokio::test]
    async fn mcp_query_vault_hydrates_select_block_fields_and_rejects_unknown_projection_keys() {
        let (vault_dir, _state, router) = build_open_state("select-block-fields");

        let valid_query = json!({
            "target": "entities",
            "filter": { "kind": "entity_id", "entityId": "4hTpDoC001" },
            "selectBlockFields": [
                { "blockDirective": "text", "fields": ["body"] }
            ]
        });
        let (http_status, http_body) = post_http_query(&router, &valid_query).await;
        assert_eq!(http_status, StatusCode::OK);

        let (mcp_status, mcp_body) = post_mcp_query(&router, valid_query).await;
        assert_eq!(mcp_status, StatusCode::OK);
        assert_eq!(mcp_body["result"]["isError"], json!(false));
        let structured = &mcp_body["result"]["structuredContent"];
        assert_eq!(
            structured, &http_body,
            "MCP and HTTP selectBlockFields projections must match identically"
        );
        assert_eq!(structured["items"][0]["id"], json!("4hTpDoC001"));
        assert_eq!(
            structured["items"][0]["blockFields"][0]["blockDirective"],
            json!("text")
        );
        assert_eq!(
            structured["items"][0]["blockFields"][0]["blockId"],
            json!("t1")
        );
        assert_eq!(
            structured["items"][0]["blockFields"][0]["fields"][0]["name"],
            json!("body")
        );

        let invalid_unknown_key_query = json!({
            "target": "entities",
            "selectBlockFields": [
                { "blockDirective": "text", "fields": ["body"], "extraKey": true }
            ]
        });
        let (bad_status, bad_body) = post_mcp_query(&router, invalid_unknown_key_query).await;
        assert_eq!(bad_status, StatusCode::OK);
        assert_eq!(bad_body["result"]["isError"], json!(true));
        assert_eq!(
            bad_body["result"]["structuredContent"]["code"],
            json!("invalid_tool_arguments")
        );

        let _ = fs::remove_dir_all(vault_dir);
    }
}
