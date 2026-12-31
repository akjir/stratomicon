// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Integration tests verifying `stratomicon-server` embedded vs. standalone vault-switching
//! policies, `MutationSource` attribution, core listener cleanup, and `GET /api/events` SSE replay.

#![forbid(unsafe_code)]

use std::error::Error;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use axum::body::Body;
use axum::http::header::{AUTHORIZATION, CONTENT_TYPE};
use axum::http::{Method, Request, StatusCode};
use http_body_util::BodyExt;
use serde_json::{json, Value};
use stratomicon_core::{
    CoreApi, RuntimeMode, SettingsBucket, SettingsScope, SettingsValue, SettingsWriteOptions,
    LOCAL_SETTINGS_FILE_NAME, MAX_EVENT_SUBSCRIBERS,
};
use stratomicon_server::{
    build_router, spawn_http_server, ServerHostMode, ServerState, MAX_SSE_CONNECTIONS,
};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;
use tokio::time::timeout;
use tower::ServiceExt;

static TEST_DIR_SEQUENCE: AtomicU64 = AtomicU64::new(0);

fn unique_temp_dir(label: &str) -> PathBuf {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |duration| duration.as_nanos());
    let sequence = TEST_DIR_SEQUENCE.fetch_add(1, Ordering::Relaxed);
    std::env::temp_dir().join(format!(
        "stratomicon-server-reactive-{label}-{}-{nanos}-{sequence}",
        std::process::id()
    ))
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

async fn send_mcp_tool_call(
    app: &axum::Router,
    id: u64,
    tool_name: &str,
    arguments: Value,
    token: Option<&str>,
) -> Result<(StatusCode, Value), Box<dyn Error>> {
    let mut builder = Request::builder()
        .method(Method::POST)
        .uri("/mcp")
        .header(CONTENT_TYPE, "application/json")
        .header(
            axum::http::header::ACCEPT,
            "application/json, text/event-stream",
        )
        .header("mcp-protocol-version", "2026-07-28")
        .header("mcp-method", "tools/call")
        .header("mcp-name", tool_name);
    if let Some(bearer) = token {
        builder = builder.header(AUTHORIZATION, format!("Bearer {bearer}"));
    }
    let payload = json!({
        "jsonrpc": "2.0",
        "id": id,
        "method": "tools/call",
        "params": {
            "name": tool_name,
            "arguments": arguments,
            "_meta": {
                "io.modelcontextprotocol/protocolVersion": "2026-07-28",
                "io.modelcontextprotocol/clientCapabilities": {}
            }
        }
    });
    let request = builder.body(Body::from(payload.to_string()))?;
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
        (
            "/api/vaults/remove",
            json!({
                "vaultId": "any-vault"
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

    let (mcp_status, mcp_reply) = send_mcp_tool_call(
        app,
        1,
        "open_vault",
        json!({ "rawPath": vault_two_str, "seedIfEmpty": true }),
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

    // Explicit opt-in via device settings unlocks remote vault switching in embedded mode.
    {
        let mut core = shared_core.lock().expect("core lock");
        let _ = core
            .settings_set(
                &SettingsScope::global("server").expect("scope"),
                "allow_remote_vault_switch",
                SettingsValue::Bool(true),
                SettingsWriteOptions::new(SettingsBucket::Device),
            )
            .expect("opt-in settings update");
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
        json!(vault_two.to_str().expect("utf8").replace('\\', "/"))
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

    let (mcp_status, _) = send_mcp_tool_call(
        &app,
        2,
        "create_folder",
        json!({ "relativePath": "mcp-folder" }),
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
    assert!(
        streamed.contains("\"entityDirective\":\"document\"")
            && streamed.contains("\"title\":\"api-note\"")
            && streamed.contains("\"blockCount\":0")
            && streamed.contains("\"revision\":\"sha256:"),
        "SSE entity_created payload must carry full incremental delta metadata: {streamed}"
    );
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

#[tokio::test]
async fn active_sse_stream_terminates_cleanly_on_server_stop_without_hanging() {
    let state = ServerState::new(RuntimeMode::LocalVault);
    let handle = spawn_http_server(
        "127.0.0.1:0".parse().expect("loopback address"),
        state.clone(),
    )
    .await
    .expect("server must bind");
    let address = handle.local_addr();

    let mut stream = TcpStream::connect(address)
        .await
        .expect("client must connect to SSE socket");
    stream
        .write_all(
            b"GET /api/events HTTP/1.1\r\nHost: 127.0.0.1\r\nAccept: text/event-stream\r\n\r\n",
        )
        .await
        .expect("SSE request must write");

    let mut response_prefix = vec![0_u8; 256];
    let bytes_read = timeout(Duration::from_secs(2), stream.read(&mut response_prefix))
        .await
        .expect("SSE headers must arrive within timeout")
        .expect("SSE header read must succeed");
    let header_text = String::from_utf8_lossy(&response_prefix[..bytes_read]);
    assert!(
        header_text.starts_with("HTTP/1.1 200 OK"),
        "expected HTTP 200 for live SSE stream, got: {header_text}"
    );

    timeout(Duration::from_secs(2), handle.stop())
        .await
        .expect("server stop must cancel active SSE streams without hanging");

    assert_eq!(
        state.get_server_status().expect("status after stop").state,
        "stopped"
    );
    drop(stream);
}

#[tokio::test]
async fn sse_events_endpoint_enforces_max_concurrent_connection_cap_and_releases_on_drop() {
    let state = ServerState::new(RuntimeMode::LocalVault);
    let app = build_router(state);

    let mut held_responses = Vec::with_capacity(MAX_SSE_CONNECTIONS);
    for index in 0..MAX_SSE_CONNECTIONS {
        let request = Request::builder()
            .method(Method::GET)
            .uri("/api/events")
            .body(Body::empty())
            .expect("SSE request");
        let response = app.clone().oneshot(request).await.expect("SSE response");
        assert_eq!(
            response.status(),
            StatusCode::OK,
            "connection {index} within MAX_SSE_CONNECTIONS must succeed"
        );
        held_responses.push(response);
    }

    let overflow_request = Request::builder()
        .method(Method::GET)
        .uri("/api/events")
        .body(Body::empty())
        .expect("overflow SSE request");
    let overflow_response = app
        .clone()
        .oneshot(overflow_request)
        .await
        .expect("overflow SSE response");
    assert_eq!(overflow_response.status(), StatusCode::SERVICE_UNAVAILABLE);
    let overflow_bytes = overflow_response
        .into_body()
        .collect()
        .await
        .expect("overflow body")
        .to_bytes();
    let overflow_json: Value = serde_json::from_slice(&overflow_bytes).expect("JSON error");
    assert_eq!(
        overflow_json["code"],
        json!("sse_connection_limit_exceeded")
    );

    held_responses.pop();

    let recovered_request = Request::builder()
        .method(Method::GET)
        .uri("/api/events")
        .body(Body::empty())
        .expect("recovered SSE request");
    let recovered_response = app
        .clone()
        .oneshot(recovered_request)
        .await
        .expect("recovered SSE response");
    assert_eq!(
        recovered_response.status(),
        StatusCode::OK,
        "dropping one active SSE stream must immediately free a connection slot"
    );
}

#[tokio::test]
async fn embedded_mode_blocks_remote_vault_removal_until_config_opt_in() {
    let workspace = unique_temp_dir("embedded-remove-lock");
    let config_directory = workspace.join("config");
    let vault_directory = workspace.join("vault-one");
    fs::create_dir_all(&config_directory).expect("config directory");
    fs::create_dir_all(&vault_directory).expect("vault directory");

    let shared_core = Arc::new(Mutex::new(CoreApi::new(RuntimeMode::LocalVault)));
    let active_vault_id = {
        let mut core = shared_core.lock().expect("core lock");
        let _ = core
            .configure_settings_path(&config_directory.join(LOCAL_SETTINGS_FILE_NAME))
            .expect("attach settings.json");
        let _ = core
            .open_vault(vault_directory.to_str().expect("utf8"), true)
            .expect("open desktop vault");
        let _ = core
            .save_shell_workspace_state(1, json!({ "pane": "editor" }), None)
            .expect("persist workspace state");
        core.list_vaults()
            .active_vault_id
            .expect("active vault registered")
    };
    let workspace_state_file = config_directory
        .join("vaults")
        .join(&active_vault_id)
        .join("state")
        .join("workspace.json");
    assert!(workspace_state_file.is_file());

    let state =
        ServerState::from_shared_core_with_mode(Arc::clone(&shared_core), ServerHostMode::Embedded);
    let app = build_router(state);

    let (status, body) = send_json(
        &app,
        Method::POST,
        "/api/vaults/remove",
        Some(json!({ "vaultId": active_vault_id })),
        None,
    )
    .await
    .expect("POST /api/vaults/remove");
    assert_eq!(status, StatusCode::CONFLICT);
    assert_eq!(body["code"], json!("vault_switch_locked_by_app"));
    assert!(
        workspace_state_file.is_file(),
        "locked embedded removal must preserve state/workspace.json"
    );
    assert_eq!(
        shared_core
            .lock()
            .expect("core lock")
            .list_vaults()
            .active_vault_id
            .as_deref(),
        Some(active_vault_id.as_str())
    );

    // After explicit desktop opt-in, remote removal succeeds.
    {
        let mut core = shared_core.lock().expect("core lock");
        let _ = core
            .settings_set(
                &SettingsScope::global("server").expect("server scope"),
                "allow_remote_vault_switch",
                SettingsValue::Bool(true),
                SettingsWriteOptions::new(SettingsBucket::Device),
            )
            .expect("enable remote vault switch");
    }
    let (unlocked_status, _) = send_json(
        &app,
        Method::POST,
        "/api/vaults/remove",
        Some(json!({ "vaultId": active_vault_id })),
        None,
    )
    .await
    .expect("unlocked POST /api/vaults/remove");
    assert_eq!(unlocked_status, StatusCode::OK);
    let _ = fs::remove_dir_all(&workspace);
}

#[tokio::test]
async fn sse_events_stream_excludes_desktop_host_only_fs_and_device_events_without_seq_gaps() {
    use stratomicon_core::SystemDeviceChangeEvent;

    let vault_dir = unique_temp_dir("sse-host-only-filter");
    let shared_core = Arc::new(Mutex::new(CoreApi::new(RuntimeMode::LocalVault)));
    let seq_before = {
        let mut core = shared_core.lock().expect("core lock");
        let _ = core
            .open_vault(vault_dir.to_str().expect("utf8"), false)
            .expect("open vault");
        core.current_event_seq()
    };

    let state = ServerState::from_shared_core(Arc::clone(&shared_core));
    let app = build_router(state);

    let sse_req = Request::builder()
        .method(Method::GET)
        .uri(format!("/api/events?since={seq_before}"))
        .body(Body::empty())
        .expect("sse req");
    let sse_resp = app.clone().oneshot(sse_req).await.expect("sse resp");
    assert_eq!(sse_resp.status(), StatusCode::OK);

    // Emit desktop host-only events while SSE client is connected, followed by a regular vault event.
    {
        let mut core = shared_core.lock().expect("core lock");
        core.emit_system_fs_changed(
            "watch-secret".to_owned(),
            "/home/private/secret.txt".to_owned(),
            "modified".to_owned(),
            Some("ext-files".to_owned()),
        );
        core.emit_system_devices_changed(SystemDeviceChangeEvent {
            bus_type: "usb".to_owned(),
            change_kind: "added".to_owned(),
            device_id: "dev-usb-secret".to_owned(),
            fs_type: Some("exfat".to_owned()),
            is_mounted: true,
            is_removable: true,
            label: "Private USB".to_owned(),
            mount_path: Some("/run/media/private/usb".to_owned()),
            owner_plugin_id: Some("ext-files".to_owned()),
            watch_id: "dev-watch-secret".to_owned(),
        });
        assert_eq!(
            core.current_event_seq(),
            seq_before,
            "desktop host-only events must not advance core sequence"
        );
        let _ = core
            .create_folder("sentinel-after-host-events")
            .expect("create folder");
    }

    let streamed = read_sse_until(sse_resp.into_body(), "sentinel-after-host-events")
        .await
        .expect("read sse stream");
    assert!(
        streamed.contains("event: folder_created")
            && streamed.contains("sentinel-after-host-events"),
        "regular vault event must arrive over SSE: {streamed}"
    );
    assert!(
        !streamed.contains("system_fs_changed")
            && !streamed.contains("system_devices_changed")
            && !streamed.contains("secret.txt")
            && !streamed.contains("dev-usb-secret"),
        "HTTP SSE must never leak desktop host-only fs/device events: {streamed}"
    );
    let expected_next_seq = seq_before + 1;
    assert!(
        streamed.contains(&format!("id: {expected_next_seq}")),
        "next vault event must keep contiguous SSE sequence id {expected_next_seq}: {streamed}"
    );
    let _ = fs::remove_dir_all(&vault_dir);
}
