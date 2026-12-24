// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! End-to-end HTTP REST and MCP `2026-07-28` transport tests for synchronization conflict
//! inspection and resolution:
//! - HTTP `GET /api/sync/conflicts`, `POST /api/sync/conflicts/get`, `POST /api/sync/conflicts/resolve`.
//! - HTTP `400` (`sync_conflict_invalid_input`), `404` (`sync_conflict_not_found`), and `409`
//!   (`revision_conflict`) error envelopes.
//! - MCP read-only exposure (`list_sync_conflicts`, `get_sync_conflict`) and strict exclusion of
//!   mutating `resolve_sync_conflict` (`-32602`).

#![forbid(unsafe_code)]

#[cfg(test)]
mod tests {
    use std::fs;
    use std::path::{Path, PathBuf};
    use std::time::{Duration, SystemTime, UNIX_EPOCH};

    use axum::body::Body;
    use axum::http::{header, Method, Request, StatusCode};
    use http_body_util::BodyExt;
    use serde_json::{json, Map as JsonMap, Value};
    use stratomicon_core::{
        ArgumentToken, BlockMember, BlockNode, BlockUpdatePatch, CreateEntityRequest, DeviceConfig,
        FieldNode, NomUtcTimestamp, RuntimeMode, SyncEngineConfig, SyncSimulator,
    };
    use stratomicon_server::{
        build_router, handle_mcp_value, McpOutcome, ServerState, MCP_PROTOCOL_VERSION,
    };
    use tower::ServiceExt;

    fn unique_temp_root(label: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_or(0, |duration| duration.as_nanos());
        std::env::temp_dir().join(format!(
            "stratomicon-server-sync-conflicts-{label}-{}-{nanos}",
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

    fn utc(raw: &str) -> NomUtcTimestamp {
        NomUtcTimestamp::parse_strict(raw).expect("valid NOM UTC timestamp")
    }

    fn mcp_meta() -> Value {
        json!({
            "io.modelcontextprotocol/protocolVersion": MCP_PROTOCOL_VERSION,
            "io.modelcontextprotocol/clientCapabilities": {},
            "io.modelcontextprotocol/clientInfo": {
                "name": "stratomicon-sync-conflict-test",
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

    async fn send_json(
        app: &axum::Router,
        method: Method,
        uri: &str,
        body: Option<Value>,
    ) -> (StatusCode, Value) {
        let mut builder = Request::builder()
            .method(method)
            .uri(uri)
            .header(header::HOST, "127.0.0.1:3847");
        let payload = match body {
            Some(value) => {
                builder = builder.header(header::CONTENT_TYPE, "application/json");
                Body::from(value.to_string())
            }
            None => Body::empty(),
        };
        let request = builder.body(payload).expect("build request");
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

    /// Creates a real multi-device sync conflict persisted in `device-b`'s vault directory and
    /// returns `(device_b_vault_dir, conflict_id, entity_id)`.
    fn seed_persisted_sync_conflict(sim_root: &Path) -> (PathBuf, String, String) {
        let plugins_dir = core_plugins_dir();
        let strict_config = SyncEngineConfig {
            escalate_concurrent_block_edits: true,
            ..SyncEngineConfig::default()
        };
        let mut simulator =
            SyncSimulator::new(sim_root, utc("2026-06-12T08:00:00Z")).expect("simulator");
        simulator
            .add_device(
                DeviceConfig::new("device-a")
                    .with_core_plugins_dir(&plugins_dir)
                    .with_sync_config(strict_config),
            )
            .expect("device-a");
        simulator
            .add_device(
                DeviceConfig::new("device-b")
                    .with_core_plugins_dir(&plugins_dir)
                    .with_sync_config(strict_config),
            )
            .expect("device-b");

        let created = simulator
            .device_mut("device-a")
            .expect("a")
            .create_entity(&CreateEntityRequest {
                blocks: vec![BlockNode {
                    children: vec![BlockMember::Field(FieldNode {
                        argument_spans: Vec::new(),
                        arguments: vec![ArgumentToken::QuotedString("Base text".to_owned())],
                        name: "body".to_owned(),
                        span: None,
                    })],
                    directive: "text".to_owned(),
                    id: "b001".to_owned(),
                    modified: Some(utc("2026-06-12T08:00:00Z")),
                    span: None,
                }],
                directive: "document".to_owned(),
                fields: vec![FieldNode {
                    argument_spans: Vec::new(),
                    arguments: vec![ArgumentToken::BareWord("0.1.0".to_owned())],
                    name: "doc_spec".to_owned(),
                    span: None,
                }],
                relative_path: Some("SyncNote.nom".to_owned()),
                title: String::new(),
            })
            .expect("create entity");
        let entity_id = created.file.entity.id.clone();

        let _ = simulator.sync_device("device-a").expect("push base");
        let _ = simulator.sync_device("device-b").expect("pull base");

        let _ = simulator.advance_all_clocks(Duration::from_mins(1));
        let _ = simulator
            .device_mut("device-a")
            .expect("a")
            .update_block(
                &entity_id,
                "b001",
                BlockUpdatePatch {
                    children: None,
                    directive: None,
                    remove_fields: Vec::new(),
                    set_fields: vec![FieldNode {
                        argument_spans: Vec::new(),
                        arguments: vec![ArgumentToken::QuotedString("Remote edit".to_owned())],
                        name: "body".to_owned(),
                        span: None,
                    }],
                },
            )
            .expect("edit A");
        let _ = simulator
            .device_mut("device-b")
            .expect("b")
            .update_block(
                &entity_id,
                "b001",
                BlockUpdatePatch {
                    children: None,
                    directive: None,
                    remove_fields: Vec::new(),
                    set_fields: vec![FieldNode {
                        argument_spans: Vec::new(),
                        arguments: vec![ArgumentToken::QuotedString("Local edit".to_owned())],
                        name: "body".to_owned(),
                        span: None,
                    }],
                },
            )
            .expect("edit B");

        let _ = simulator.sync_device("device-a").expect("push A");
        let cycle = simulator.sync_device("device-b").expect("conflict on B");
        assert_eq!(cycle.conflicts.len(), 1);
        let conflict_id = cycle.conflicts[0].conflict_id.clone();
        let vault_dir = simulator
            .device("device-b")
            .expect("b")
            .vault_dir()
            .to_path_buf();
        (vault_dir, conflict_id, entity_id)
    }

    #[tokio::test]
    async fn http_and_mcp_sync_conflict_endpoints_enforce_occ_validation_and_mcp_boundaries() {
        let sim_root = unique_temp_root("http-mcp");
        let (vault_dir, conflict_id, entity_id) = seed_persisted_sync_conflict(&sim_root);

        let state = ServerState::new(RuntimeMode::LocalVault);
        state
            .configure_core_plugins_dir(&core_plugins_dir())
            .expect("core plugins");
        state
            .open_vault(Some(vault_dir.to_str().expect("utf8 path")), false)
            .expect("open conflicted vault");
        let app = build_router(state.clone());

        // 1. MCP exposes read-only `list_sync_conflicts` & `get_sync_conflict`, excludes `resolve_sync_conflict`.
        let tools_resp = call_mcp_method(&state, 1, "tools/list", &json!({ "_meta": mcp_meta() }));
        let tools = tools_resp["result"]["tools"]
            .as_array()
            .expect("tools array");
        let tool_names: Vec<&str> = tools
            .iter()
            .filter_map(|tool| tool["name"].as_str())
            .collect();
        assert!(tool_names.contains(&"list_sync_conflicts"));
        assert!(tool_names.contains(&"get_sync_conflict"));
        assert!(
            !tool_names.contains(&"resolve_sync_conflict"),
            "resolve_sync_conflict must stay excluded from MCP"
        );
        for read_tool in ["list_sync_conflicts", "get_sync_conflict"] {
            let meta = tools
                .iter()
                .find(|tool| tool["name"].as_str() == Some(read_tool))
                .expect("tool metadata");
            assert_eq!(meta["annotations"]["readOnlyHint"], json!(true));
        }

        let forbidden_resolve = call_mcp_tool(
            &state,
            2,
            "resolve_sync_conflict",
            json!({ "conflictId": conflict_id, "strategy": "keep_local" }),
        );
        assert_eq!(forbidden_resolve["error"]["code"], json!(-32602));

        let mcp_list = call_mcp_tool(&state, 3, "list_sync_conflicts", json!({}));
        assert_eq!(mcp_list["result"]["isError"], json!(false));
        assert_eq!(
            mcp_list["result"]["structuredContent"]["conflicts"]
                .as_array()
                .expect("conflicts array")
                .len(),
            1
        );

        let mcp_detail = call_mcp_tool(
            &state,
            4,
            "get_sync_conflict",
            json!({ "conflictId": conflict_id }),
        );
        assert_eq!(mcp_detail["result"]["isError"], json!(false));
        assert_eq!(
            mcp_detail["result"]["structuredContent"]["report"]["conflictId"],
            json!(conflict_id)
        );
        assert_eq!(
            mcp_detail["result"]["structuredContent"]["blockDiffs"]
                .as_array()
                .expect("blockDiffs")
                .len(),
            1
        );

        // 2. HTTP GET /api/sync/conflicts & POST /api/sync/conflicts/get.
        let (list_status, list_body) =
            send_json(&app, Method::GET, "/api/sync/conflicts", None).await;
        assert_eq!(list_status, StatusCode::OK);
        assert_eq!(list_body.as_array().expect("array").len(), 1);

        let (bad_id_status, bad_id_body) = send_json(
            &app,
            Method::POST,
            "/api/sync/conflicts/get",
            Some(json!({ "conflictId": "invalid_prefix" })),
        )
        .await;
        assert_eq!(bad_id_status, StatusCode::BAD_REQUEST);
        assert_eq!(bad_id_body["code"], json!("sync_conflict_invalid_input"));

        let (missing_status, missing_body) = send_json(
            &app,
            Method::POST,
            "/api/sync/conflicts/get",
            Some(json!({ "conflictId": "sc-0000000000000000" })),
        )
        .await;
        assert_eq!(missing_status, StatusCode::NOT_FOUND);
        assert_eq!(missing_body["code"], json!("sync_conflict_not_found"));

        let (detail_status, detail_body) = send_json(
            &app,
            Method::POST,
            "/api/sync/conflicts/get",
            Some(json!({ "conflictId": conflict_id })),
        )
        .await;
        assert_eq!(detail_status, StatusCode::OK);
        let live_revision = detail_body["currentLocalRevision"]
            .as_str()
            .expect("currentLocalRevision")
            .to_owned();

        // 3. Invalid manual merge returns HTTP 400 and keeps conflict open.
        let (bad_merge_status, bad_merge_body) = send_json(
            &app,
            Method::POST,
            "/api/sync/conflicts/resolve",
            Some(json!({
                "request": {
                    "conflictId": conflict_id,
                    "expectedRevision": live_revision,
                    "strategy": "apply_manual_merge",
                    "mergedContent": "INVALID NOM SYNTAX {{"
                }
            })),
        )
        .await;
        assert_eq!(bad_merge_status, StatusCode::BAD_REQUEST);
        assert!(
            bad_merge_body["code"]
                .as_str()
                .is_some_and(|code| code.starts_with("nom_")),
            "expected NOM syntax error code, got {bad_merge_body:?}"
        );

        // 4. Stale expectedRevision returns HTTP 409 with revision_conflict envelope.
        let fake_stale = format!("sha256:{}", "0".repeat(64));
        let (occ_status, occ_body) = send_json(
            &app,
            Method::POST,
            "/api/sync/conflicts/resolve",
            Some(json!({
                "conflictId": conflict_id,
                "expectedRevision": fake_stale,
                "strategy": "keep_remote"
            })),
        )
        .await;
        assert_eq!(occ_status, StatusCode::CONFLICT);
        assert_eq!(occ_body["code"], json!("revision_conflict"));
        assert_eq!(occ_body["currentRevision"], json!(live_revision));

        // 5. Valid resolution succeeds (HTTP 200), clears conflict, and updates entity content.
        let (ok_status, ok_body) = send_json(
            &app,
            Method::POST,
            "/api/sync/conflicts/resolve",
            Some(json!({
                "request": {
                    "conflictId": conflict_id,
                    "expectedRevision": live_revision,
                    "strategy": "keep_remote"
                }
            })),
        )
        .await;
        assert_eq!(ok_status, StatusCode::OK);
        assert_eq!(ok_body["remainingConflictCount"], json!(0));
        assert_eq!(ok_body["strategy"], json!("keep_remote"));

        let (after_status, after_list) =
            send_json(&app, Method::GET, "/api/sync/conflicts", None).await;
        assert_eq!(after_status, StatusCode::OK);
        assert!(after_list.as_array().expect("array").is_empty());

        let (entity_status, entity_body) = send_json(
            &app,
            Method::GET,
            &format!("/api/entities/{entity_id}"),
            None,
        )
        .await;
        assert_eq!(entity_status, StatusCode::OK);
        assert!(entity_body["rawNom"]
            .as_str()
            .expect("rawNom")
            .contains("Remote edit"));

        let _ = fs::remove_dir_all(&sim_root);
    }
}
