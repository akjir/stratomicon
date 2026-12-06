// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Integration tests verifying `stratomicon-server` embedded vs. standalone vault-switching
//! policies, `MutationSource` attribution, core listener cleanup, and `GET /api/events` SSE replay.

#![forbid(unsafe_code)]

use std::error::Error;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{SystemTime, UNIX_EPOCH};

use axum::body::Body;
use axum::http::header::{AUTHORIZATION, CONTENT_TYPE};
use axum::http::{Method, Request, StatusCode};
use http_body_util::BodyExt;
use serde_json::{json, Value};
use stratomicon_core::{ConfigScope, ConfigValue, CoreApi, RuntimeMode, MAX_EVENT_SUBSCRIBERS};
use stratomicon_server::{build_router, ServerHostMode, ServerState};
use tower::ServiceExt;

fn unique_temp_dir(label: &str) -> PathBuf {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |duration| duration.as_nanos());
    std::env::temp_dir().join(format!("stratomicon-server-reactive-{label}-{nanos}"))
}

async fn send_json(
    app: &axum::Router,
    method: Method,
    uri: &str,
    payload: Option<Value>,
    token: Option<&str>,
) -> Result<(StatusCode, Value), Box<dyn Error>> {
    let mut builder = Request::builder().method(method).uri(uri);
    if let Some(bearer) = token {
        builder = builder.header(AUTHORIZATION, format!("Bearer {bearer}"));
    }
    let body = match payload {
        Some(value) => {
            builder = builder.header(CONTENT_TYPE, "application/json");
            Body::from(value.to_string())
        }
        None => Body::empty(),
    };
    let request = builder.body(body)?;
    let response = app.clone().oneshot(request).await?;
    let status = response.status();
    let bytes = response.into_body().collect().await?.to_bytes();
    let json_value = serde_json::from_slice(&bytes).unwrap_or(Value::Null);
    Ok((status, json_value))
}

async fn read_sse_until(
    mut body: Body,
    expected_substring: &str,
) -> Result<String, Box<dyn Error>> {
    let mut collected = String::new();
    while let Some(frame_result) = body.frame().await {
        let frame = frame_result?;
        if let Ok(bytes) = frame.into_data() {
            collected.push_str(&String::from_utf8_lossy(&bytes));
            if collected.contains(expected_substring) {
                break;
            }
        }
    }
    Ok(collected)
}

async fn assert_embedded_vault_switches_blocked(
    app: &axum::Router,
    vault_two: &Path,
    parent_dir: &Path,
) -> Result<(), Box<dyn Error>> {
    let vault_two_str = vault_two.to_string_lossy();
    let parent_str = parent_dir.to_string_lossy();
    let blocked_requests = [
        (
            "/api/vault/open",
            json!({ "rawPath": vault_two_str, "seedIfEmpty": true }),
        ),
        ("/api/vault/close", json!({})),
        (
            "/api/runtime/vault-path",
            json!({ "rawPath": vault_two_str }),
        ),
        (
            "/api/vaults/create",
            json!({
                "parentPath": parent_str,
                "vaultName": "RemoteCreated",
                "seedIfEmpty": false
            }),
        ),
        (
            "/api/vaults/move",
            json!({
                "vaultId": "any-vault",
                "newParentPath": parent_str
            }),
        ),
        (
            "/api/vaults/rename",
            json!({
                "vaultId": "any-vault",
                "newName": "RenamedRemote"
            }),
        ),
    ];

    for (path, payload) in blocked_requests {
        let (status, body) = send_json(app, Method::POST, path, Some(payload), None).await?;
        assert_eq!(status, StatusCode::CONFLICT, "expected 409 for {path}");
        assert_eq!(
            body["code"],
            json!("vault_switch_locked_by_app"),
            "expected lock code for {path}"
        );
    }

    let (mcp_status, mcp_reply) = send_json(
        app,
        Method::POST,
        "/mcp",
        Some(json!({
            "jsonrpc": "2.0",
            "id": 1,
            "method": "tools/call",
            "params": {
                "name": "open_vault",
                "arguments": { "rawPath": vault_two_str, "seedIfEmpty": true }
            }
        })),
        None,
    )
    .await?;
    assert_eq!(mcp_status, StatusCode::OK);
    assert_eq!(mcp_reply["result"]["isError"], json!(true));
    let mcp_text = mcp_reply["result"]["content"][0]["text"]
        .as_str()
        .unwrap_or("");
    assert!(
        mcp_text.contains("desktop app is running"),
        "expected embedded lock message in MCP response, got: {mcp_text}"
    );
    Ok(())
}

#[tokio::test]
async fn embedded_mode_blocks_remote_vault_switching_until_config_opt_in() {
    let workspace = unique_temp_dir("embedded-policy");
    let vault_one = workspace.join("vault-one");
    let vault_two = workspace.join("vault-two");
    let parent_dir = workspace.join("parents");
    fs::create_dir_all(&vault_one).expect("vault one dir");
    fs::create_dir_all(&vault_two).expect("vault two dir");
    fs::create_dir_all(&parent_dir).expect("parent dir");

    let shared_core = Arc::new(Mutex::new(CoreApi::new(RuntimeMode::LocalVault)));
    {
        let mut core = shared_core.lock().expect("core lock");
        let _ = core
            .open_vault(vault_one.to_str().expect("utf8"), true)
            .expect("initial desktop vault open");
    }

    let state =
        ServerState::from_shared_core_with_mode(Arc::clone(&shared_core), ServerHostMode::Embedded);
    let app = build_router(state);

    let (status_code, server_status) =
        send_json(&app, Method::GET, "/api/server/status", None, None)
            .await
            .expect("server status");
    assert_eq!(status_code, StatusCode::OK);
    assert_eq!(server_status["mode"], json!("embedded"));
    assert_eq!(server_status["allowRemoteVaultSwitch"], json!(false));

    assert_embedded_vault_switches_blocked(&app, &vault_two, &parent_dir)
        .await
        .expect("embedded lock verification");

    // Explicit opt-in via config.nom unlocks remote vault switching in embedded mode.
    {
        let mut core = shared_core.lock().expect("core lock");
        let _ = core
            .set_config_option(
                ConfigScope::module("server").expect("scope"),
                "allow_remote_vault_switch",
                ConfigValue::Bool(true),
            )
            .expect("opt-in config update");
    }

    let (unlocked_status, unlocked_server) =
        send_json(&app, Method::GET, "/api/server/status", None, None)
            .await
            .expect("unlocked status");
    assert_eq!(unlocked_status, StatusCode::OK);
    assert_eq!(unlocked_server["allowRemoteVaultSwitch"], json!(true));

    let (switched_status, switched_snapshot) = send_json(
        &app,
        Method::POST,
        "/api/vault/open",
        Some(json!({ "rawPath": vault_two.to_str().expect("utf8"), "seedIfEmpty": true })),
        None,
    )
    .await
    .expect("remote open");
    assert_eq!(switched_status, StatusCode::OK);
    assert_eq!(
        switched_snapshot["vaultPath"],
        json!(vault_two.to_str().expect("utf8"))
    );

    let (closed_ok, _) = send_json(
        &app,
        Method::POST,
        "/api/vault/close",
        Some(json!({})),
        None,
    )
    .await
    .expect("remote close");
    assert_eq!(closed_ok, StatusCode::OK);

    let _ = fs::remove_dir_all(&workspace);
}

#[tokio::test]
async fn sse_events_endpoint_streams_live_events_replays_history_and_enforces_auth() {
    let vault_dir = unique_temp_dir("sse-stream");
    let token = "secret-sse-token";
    let state = ServerState::new(RuntimeMode::LocalVault).with_auth_token(Some(token.to_owned()));
    let app = build_router(state);

    let unauth_req = Request::builder()
        .method(Method::GET)
        .uri("/api/events")
        .body(Body::empty())
        .expect("req");
    let unauth_resp = app.clone().oneshot(unauth_req).await.expect("resp");
    assert_eq!(unauth_resp.status(), StatusCode::UNAUTHORIZED);

    let (open_status, _) = send_json(
        &app,
        Method::POST,
        "/api/vault/open",
        Some(json!({ "rawPath": vault_dir.to_str().expect("utf8"), "seedIfEmpty": true })),
        Some(token),
    )
    .await
    .expect("open vault");
    assert_eq!(open_status, StatusCode::OK);

    let (_, runtime) = send_json(&app, Method::GET, "/api/runtime/status", None, Some(token))
        .await
        .expect("runtime status");
    let seq_before_doc = runtime["eventSeq"].as_u64().expect("eventSeq u64");
    assert_eq!(runtime["vaultState"], json!("open"));
    assert!(runtime["vaultEpoch"].as_u64().unwrap_or(0) >= 1);

    let sse_req = Request::builder()
        .method(Method::GET)
        .uri(format!("/api/events?since={seq_before_doc}"))
        .header(AUTHORIZATION, format!("Bearer {token}"))
        .body(Body::empty())
        .expect("sse req");
    let sse_resp = app.clone().oneshot(sse_req).await.expect("sse resp");
    assert_eq!(sse_resp.status(), StatusCode::OK);
    let content_type = sse_resp
        .headers()
        .get(CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("");
    assert!(content_type.starts_with("text/event-stream"));

    let (create_status, created_entity) = send_json(
        &app,
        Method::POST,
        "/api/entities/create",
        Some(json!({
            "request": {
                "directive": "document",
                "relativePath": "live/api-note.nom",
                "title": "API Added Note",
                "fields": [],
                "blocks": []
            }
        })),
        Some(token),
    )
    .await
    .expect("create entity");
    assert_eq!(create_status, StatusCode::OK);
    let entity_id = created_entity["file"]["entity"]["id"]
        .as_str()
        .expect("entity id");

    let (mcp_status, _) = send_json(
        &app,
        Method::POST,
        "/mcp",
        Some(json!({
            "jsonrpc": "2.0",
            "id": 2,
            "method": "tools/call",
            "params": {
                "name": "create_folder",
                "arguments": { "relativePath": "mcp-folder" }
            }
        })),
        Some(token),
    )
    .await
    .expect("mcp create folder");
    assert_eq!(mcp_status, StatusCode::OK);

    let streamed = read_sse_until(sse_resp.into_body(), "mcp-folder")
        .await
        .expect("read sse stream");
    assert!(streamed.contains("event: entity_created"));
    assert!(streamed.contains(entity_id) && streamed.contains("\"source\":\"api\""));
    assert!(streamed.contains("event: folder_created") && streamed.contains("\"source\":\"mcp\""));

    let resync_req = Request::builder()
        .method(Method::GET)
        .uri("/api/events")
        .header(AUTHORIZATION, format!("Bearer {token}"))
        .header("Last-Event-ID", "999999")
        .body(Body::empty())
        .expect("resync req");
    let resync_resp = app.clone().oneshot(resync_req).await.expect("resync resp");
    assert_eq!(resync_resp.status(), StatusCode::OK);
    let resync_text = read_sse_until(resync_resp.into_body(), "sequence_ahead_of_core")
        .await
        .expect("read resync sse");
    assert!(resync_text.contains("event: resync_required"));

    let _ = fs::remove_dir_all(&vault_dir);
}

#[test]
fn dropping_embedded_server_states_unsubscribes_core_event_listeners() {
    let shared_core = Arc::new(Mutex::new(CoreApi::new(RuntimeMode::LocalVault)));
    for _ in 0..(MAX_EVENT_SUBSCRIBERS + 10) {
        let state = ServerState::from_shared_core(Arc::clone(&shared_core));
        assert!(state.get_runtime_status().is_ok());
        drop(state);
    }
    let mut core = shared_core.lock().expect("core lock");
    let sub_id = core
        .subscribe_events(Arc::new(|_| {}))
        .expect("subscriber slots must not leak");
    assert!(core.unsubscribe_events(sub_id));
}
