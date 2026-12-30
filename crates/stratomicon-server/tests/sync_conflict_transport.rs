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
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::time::{Duration, SystemTime, UNIX_EPOCH};

    use axum::body::Body;
    use axum::http::{header, Method, Request, StatusCode};
    use http_body_util::BodyExt;
    use serde_json::{json, Map as JsonMap, Value};
    use stratomicon_core::{
        ArgumentToken, BlockMember, BlockNode, BlockUpdatePatch, CreateEntityRequest, DeviceConfig,
        FieldNode, NomUtcTimestamp, RuntimeMode, SyncEngineConfig, SyncSimulator,
        LOCAL_SETTINGS_FILE_NAME,
    };
    use stratomicon_server::{
        build_router, handle_mcp_value, McpOutcome, ServerState, MCP_PROTOCOL_VERSION,
    };
    use tower::ServiceExt;

    static TEST_ROOT_SEQUENCE: AtomicU64 = AtomicU64::new(0);

    fn unique_temp_root(label: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_or(0, |duration| duration.as_nanos());
        let sequence = TEST_ROOT_SEQUENCE.fetch_add(1, Ordering::Relaxed);
        std::env::temp_dir().join(format!(
            "stratomicon-server-sync-conflicts-{label}-{}-{nanos}-{sequence}",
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

    /// Creates a real multi-device sync conflict persisted in `device-b`'s local state directory and
    /// returns `(device_b_vault_dir, device_b_config_path, conflict_id, entity_id)`.
    fn seed_persisted_sync_conflict(sim_root: &Path) -> (PathBuf, PathBuf, String, String) {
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
                attributes: std::collections::BTreeMap::new(),
                blocks: vec![BlockNode {
                    attributes: std::collections::BTreeMap::new(),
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
                    attributes: None,
                    remove_attributes: Vec::new(),
                    set_attributes: std::collections::BTreeMap::new(),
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
                    attributes: None,
                    remove_attributes: Vec::new(),
                    set_attributes: std::collections::BTreeMap::new(),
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
        let device_b = simulator.device("device-b").expect("b");
        let vault_dir = device_b.vault_dir().to_path_buf();
        let settings_path = device_b.app_data_dir().join(LOCAL_SETTINGS_FILE_NAME);
        (vault_dir, settings_path, conflict_id, entity_id)
    }

    #[tokio::test]
    async fn http_and_mcp_sync_conflict_endpoints_enforce_occ_validation_and_mcp_boundaries() {
        let sim_root = unique_temp_root("http-mcp");
        let (vault_dir, settings_path, conflict_id, entity_id) =
            seed_persisted_sync_conflict(&sim_root);

        let state = ServerState::new(RuntimeMode::LocalVault);
        state
            .configure_settings_path(&settings_path)
            .expect("configure device-b settings path");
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
        assert_eq!(
            after_list.as_array().expect("array"),
            &Vec::<serde_json::Value>::new()
        );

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

    #[tokio::test]
    async fn http_and_mcp_webdav_sync_endpoints_enforce_validation_credentials_and_mcp_boundaries()
    {
        let root = unique_temp_root("webdav-transport");
        let vault_dir = root.join("vault");
        let settings_path = root.join(LOCAL_SETTINGS_FILE_NAME);
        fs::create_dir_all(&vault_dir).expect("create vault dir");

        let state = ServerState::new(RuntimeMode::LocalVault);
        state
            .configure_settings_path(&settings_path)
            .expect("configure settings path");
        state
            .configure_core_plugins_dir(&core_plugins_dir())
            .expect("load core plugins");
        let _ = state
            .open_vault(Some(vault_dir.to_str().expect("utf8 path")), false)
            .expect("open vault");
        let app = build_router(state.clone());

        // 1. Initial GET /api/sync/status and MCP get_sync_status report unconfigured vault cleanly.
        let (status_code, status_body) =
            send_json(&app, Method::GET, "/api/sync/status", None).await;
        assert_eq!(status_code, StatusCode::OK);
        assert_eq!(status_body["configured"], json!(false));
        assert_eq!(status_body["enabled"], json!(false));
        assert_eq!(status_body["hasCredentials"], json!(false));
        assert_eq!(status_body["syncMode"], json!("manual"));

        let mcp_status = call_mcp_tool(&state, 10, "get_sync_status", json!({}));
        assert_eq!(mcp_status["result"]["isError"], json!(false));
        assert_eq!(
            mcp_status["result"]["structuredContent"]["configured"],
            json!(false)
        );
        assert_eq!(
            mcp_status["result"]["structuredContent"]["unresolvedConflictCount"],
            json!(0)
        );

        // 2. Privileged WebDAV mutation/probe commands are strictly excluded from MCP (-32602).
        for excluded_tool in [
            "configure_webdav_sync",
            "get_webdav_sync_config",
            "test_webdav_connection",
            "trigger_sync",
        ] {
            let denied = call_mcp_tool(&state, 11, excluded_tool, json!({}));
            assert_eq!(
                denied["error"]["code"],
                json!(-32602),
                "MCP must exclude `{excluded_tool}`"
            );
        }

        // 3. Triggering sync while unconfigured returns HTTP 409 sync_not_configured.
        let (unconfigured_status, unconfigured_body) =
            send_json(&app, Method::POST, "/api/sync/trigger", Some(json!({}))).await;
        assert_eq!(unconfigured_status, StatusCode::CONFLICT);
        assert_eq!(unconfigured_body["code"], json!("sync_not_configured"));

        // 4. Configuring plaintext public http:// is rejected with HTTP 400 sync_config_invalid.
        let (tls_status, tls_body) = send_json(
            &app,
            Method::POST,
            "/api/sync/webdav/config/set",
            Some(json!({
                "request": {
                    "allowInsecureLocalHttp": true,
                    "basePath": "notes",
                    "enabled": true,
                    "password": "NeverLoggedPassword!",
                    "syncIntervalSeconds": 180,
                    "syncMode": "interval",
                    "url": "http://example.com/dav",
                    "username": "alice"
                }
            })),
        )
        .await;
        assert_eq!(tls_status, StatusCode::BAD_REQUEST);
        assert_eq!(tls_body["code"], json!("sync_config_invalid"));
        assert!(!tls_body.to_string().contains("NeverLoggedPassword!"));

        // 5. Valid HTTPS configuration stores non-secret fields + credentials without echoing password.
        let (cfg_status, cfg_body) = send_json(
            &app,
            Method::POST,
            "/api/sync/webdav/config/set",
            Some(json!({
                "request": {
                    "allowInsecureLocalHttp": false,
                    "basePath": "team/vault",
                    "enabled": true,
                    "password": "SecretHttpPassword!99",
                    "syncIntervalSeconds": 240,
                    "syncMode": "interval",
                    "url": "https://dav.example.com/remote.php/dav/files/alice",
                    "username": "alice"
                }
            })),
        )
        .await;
        assert_eq!(cfg_status, StatusCode::OK);
        assert_eq!(cfg_body["configured"], json!(true));
        assert_eq!(cfg_body["enabled"], json!(true));
        assert_eq!(cfg_body["hasCredentials"], json!(true));
        assert_eq!(cfg_body["basePath"], json!("team/vault"));
        assert_eq!(cfg_body["syncIntervalSeconds"], json!(240));
        assert_eq!(cfg_body["syncMode"], json!("interval"));
        assert!(!cfg_body.to_string().contains("SecretHttpPassword!99"));

        let (get_cfg_status, get_cfg_body) =
            send_json(&app, Method::GET, "/api/sync/webdav/config", None).await;
        assert_eq!(get_cfg_status, StatusCode::OK);
        assert_eq!(get_cfg_body, cfg_body);

        // 6. Connection test override against a closed loopback port returns sanitized ok=false.
        let closed_listener = std::net::TcpListener::bind("127.0.0.1:0").expect("bind temp port");
        let closed_port = closed_listener.local_addr().expect("local addr").port();
        drop(closed_listener);
        let (probe_status, probe_body) = send_json(
            &app,
            Method::POST,
            "/api/sync/webdav/test",
            Some(json!({
                "request": {
                    "allowInsecureLocalHttp": true,
                    "basePath": "",
                    "password": "TransientProbeSecret!42",
                    "url": format!("http://127.0.0.1:{closed_port}/dav"),
                    "username": "alice"
                }
            })),
        )
        .await;
        assert_eq!(probe_status, StatusCode::OK);
        assert_eq!(probe_body["ok"], json!(false));
        assert_eq!(probe_body["errorCode"], json!("sync_remote_unavailable"));
        assert!(!probe_body.to_string().contains("TransientProbeSecret!42"));

        // 7. Clearing credentials drops hasCredentials to false while keeping non-secret URL.
        let (clear_status, clear_body) = send_json(
            &app,
            Method::POST,
            "/api/sync/webdav/config/set",
            Some(json!({
                "allowInsecureLocalHttp": false,
                "basePath": "team/vault",
                "clearCredentials": true,
                "enabled": false,
                "syncIntervalSeconds": 240,
                "syncMode": "manual",
                "url": "https://dav.example.com/remote.php/dav/files/alice",
                "username": "alice"
            })),
        )
        .await;
        assert_eq!(clear_status, StatusCode::OK);
        assert_eq!(clear_body["hasCredentials"], json!(false));
        assert_eq!(clear_body["enabled"], json!(false));

        let _ = fs::remove_dir_all(&root);
    }

    #[tokio::test]
    async fn webdav_sync_endpoints_reject_malformed_wrapped_payloads_without_wiping_config() {
        let root = unique_temp_root("webdav-malformed-wrapper");
        let vault_dir = root.join("vault");
        let settings_path = root.join(LOCAL_SETTINGS_FILE_NAME);
        fs::create_dir_all(&vault_dir).expect("create vault dir");

        let state = ServerState::new(RuntimeMode::LocalVault);
        state
            .configure_settings_path(&settings_path)
            .expect("configure settings path");
        state
            .configure_core_plugins_dir(&core_plugins_dir())
            .expect("load core plugins");
        let _ = state
            .open_vault(Some(vault_dir.to_str().expect("utf8 path")), false)
            .expect("open vault");
        let app = build_router(state);

        // 1. Seed a valid saved WebDAV configuration.
        let (seed_status, seed_body) = send_json(
            &app,
            Method::POST,
            "/api/sync/webdav/config/set",
            Some(json!({
                "request": {
                    "allowInsecureLocalHttp": false,
                    "basePath": "keep/this",
                    "enabled": true,
                    "password": "DoNotWipePassword!1",
                    "syncIntervalSeconds": 300,
                    "syncMode": "interval",
                    "url": "https://dav.example.com/vault",
                    "username": "alice"
                }
            })),
        )
        .await;
        assert_eq!(seed_status, StatusCode::OK);
        assert_eq!(seed_body["configured"], json!(true));
        assert_eq!(seed_body["enabled"], json!(true));
        assert_eq!(seed_body["hasCredentials"], json!(true));

        // 2. Any malformed `{ "request": ... }` payload must fail closed with HTTP 400 and never wipe saved config.
        let malformed_config_payloads = [
            json!({ "request": { "syncMode": "bogus_mode" } }),
            json!({ "request": { "syncIntervalSeconds": "not-a-number" } }),
            json!({ "request": null }),
            json!({ "request": "not-an-object" }),
            json!({ "request": {}, "url": "https://override.example.com/dav" }),
        ];
        for payload in malformed_config_payloads {
            let (status, body) = send_json(
                &app,
                Method::POST,
                "/api/sync/webdav/config/set",
                Some(payload.clone()),
            )
            .await;
            assert_eq!(
                status,
                StatusCode::BAD_REQUEST,
                "malformed config payload must return 400: {payload}"
            );
            assert_eq!(body["code"], json!("invalid_json_payload"));
        }

        // Verify saved WebDAV config is completely untouched.
        let (after_status, after_cfg) =
            send_json(&app, Method::GET, "/api/sync/webdav/config", None).await;
        assert_eq!(after_status, StatusCode::OK);
        assert_eq!(after_cfg, seed_body);

        // 3. Malformed `{ "request": ... }` payloads on /api/sync/webdav/test must also fail closed with 400.
        let malformed_test_payloads = [
            json!({ "request": { "allowInsecureLocalHttp": "not-a-bool" } }),
            json!({ "request": null }),
            json!({ "request": "bad" }),
            json!({ "request": {}, "url": "http://127.0.0.1:9/dav" }),
        ];
        for payload in malformed_test_payloads {
            let (status, body) = send_json(
                &app,
                Method::POST,
                "/api/sync/webdav/test",
                Some(payload.clone()),
            )
            .await;
            assert_eq!(
                status,
                StatusCode::BAD_REQUEST,
                "malformed test payload must return 400: {payload}"
            );
            assert_eq!(body["code"], json!("invalid_json_payload"));
        }

        // 4. Valid flattened DTO payload on /api/sync/webdav/test still decodes cleanly.
        let closed_listener = std::net::TcpListener::bind("127.0.0.1:0").expect("bind temp port");
        let closed_port = closed_listener.local_addr().expect("local addr").port();
        drop(closed_listener);
        let (flat_status, flat_body) = send_json(
            &app,
            Method::POST,
            "/api/sync/webdav/test",
            Some(json!({
                "allowInsecureLocalHttp": true,
                "url": format!("http://127.0.0.1:{closed_port}/dav")
            })),
        )
        .await;
        assert_eq!(flat_status, StatusCode::OK);
        assert_eq!(flat_body["ok"], json!(false));

        let _ = fs::remove_dir_all(&root);
    }
}
