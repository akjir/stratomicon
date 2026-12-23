// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Cross-transport optimistic concurrency control (OCC) integration tests for `stratomicon-server`.
//!
//! Exercises competing HTTP REST (`/api/*`), MCP (`POST /mcp`), and barrier-synchronized multi-thread
//! `CoreBridge` writers operating on the same shared `ServerState` and vault files.

#![forbid(unsafe_code)]

#[cfg(test)]
mod tests {
    use std::collections::BTreeSet;
    use std::fs;
    use std::path::{Path, PathBuf};
    use std::process;
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::sync::{Arc, Barrier, Mutex};
    use std::thread;
    use std::time::{SystemTime, UNIX_EPOCH};

    use axum::body::Body;
    use axum::http::{header, Method, Request, StatusCode};
    use axum::Router;
    use http_body_util::BodyExt;
    use serde_json::{json, Map as JsonMap, Value};
    use stratomicon_core::{
        CoreApi, CoreError, IndexHealthStatus, MutationSource, Revision, RuntimeMode,
    };
    use stratomicon_protocol::{CoreBridge, CoreBridgeError};
    use stratomicon_server::{build_router, ServerHostMode, ServerState, MCP_PROTOCOL_VERSION};
    use tower::ServiceExt;

    static TEMP_VAULT_SEQUENCE: AtomicU64 = AtomicU64::new(0);

    fn unique_temp_vault(label: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_or(0, |duration| duration.as_nanos());
        let sequence = TEMP_VAULT_SEQUENCE.fetch_add(1, Ordering::Relaxed);
        std::env::temp_dir().join(format!(
            "stratomicon-server-conflicts-{label}-{}-{nanos}-{sequence}",
            process::id()
        ))
    }

    fn core_plugins_dir() -> PathBuf {
        PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("..")
            .join("..")
            .join("plugins")
            .join("core")
    }

    fn setup_shared_server(vault_dir: &Path) -> (CoreBridge, Router) {
        let shared_core = Arc::new(Mutex::new(CoreApi::new(RuntimeMode::LocalVault)));
        let bridge = CoreBridge::from_shared(Arc::clone(&shared_core), MutationSource::Api);
        let state =
            ServerState::from_shared_core_with_mode(shared_core, ServerHostMode::Standalone);
        state
            .configure_core_plugins_dir(&core_plugins_dir())
            .expect("bundled core plugins must load");
        let vault_str = vault_dir.to_str().expect("utf8 vault path");
        state
            .open_vault(Some(vault_str), true)
            .expect("open seeded vault");
        let router = build_router(state);
        (bridge, router)
    }

    fn default_mcp_meta() -> Value {
        json!({
            "io.modelcontextprotocol/protocolVersion": MCP_PROTOCOL_VERSION,
            "io.modelcontextprotocol/clientCapabilities": {},
            "io.modelcontextprotocol/clientInfo": {
                "name": "stratomicon-conflict-test-client",
                "version": "1.0.0"
            }
        })
    }

    fn mcp_tool_call(id: u64, tool_name: &str, arguments: Value) -> Value {
        let mut params = JsonMap::new();
        params.insert("name".to_owned(), Value::String(tool_name.to_owned()));
        params.insert("arguments".to_owned(), arguments);
        params.insert("_meta".to_owned(), default_mcp_meta());
        json!({
            "jsonrpc": "2.0",
            "id": id,
            "method": "tools/call",
            "params": Value::Object(params)
        })
    }

    async fn send_http_json(
        router: &Router,
        method: Method,
        uri: &str,
        body: Option<Value>,
    ) -> (StatusCode, Value) {
        let builder = Request::builder().method(method).uri(uri);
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
            .expect("router oneshot must succeed");
        let status = response.status();
        let bytes = response
            .into_body()
            .collect()
            .await
            .expect("response body must collect")
            .to_bytes();
        let parsed = if bytes.is_empty() {
            Value::Null
        } else {
            serde_json::from_slice(&bytes).expect("response must be valid JSON")
        };
        (status, parsed)
    }

    async fn call_mcp_tool(router: &Router, id: u64, tool_name: &str, arguments: Value) -> Value {
        let payload = mcp_tool_call(id, tool_name, arguments);
        let request = Request::builder()
            .method(Method::POST)
            .uri("/mcp")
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
            .expect("MCP oneshot must succeed");
        assert_eq!(response.status(), StatusCode::OK);
        let bytes = response
            .into_body()
            .collect()
            .await
            .expect("MCP response body must collect")
            .to_bytes();
        serde_json::from_slice(&bytes).expect("MCP response must be valid JSON")
    }

    fn text_block_json(block_id: &str, body: &str) -> Value {
        json!({
            "id": block_id,
            "directive": "text",
            "children": [{
                "kind": "field",
                "name": "body",
                "arguments": [{ "kind": "quoted", "value": body }]
            }]
        })
    }

    fn assert_no_tmp_files(vault_root: &Path) {
        let mut pending = vec![vault_root.to_path_buf()];
        while let Some(dir) = pending.pop() {
            let Ok(entries) = fs::read_dir(&dir) else {
                continue;
            };
            for entry in entries.flatten() {
                let path = entry.path();
                if entry.file_type().is_ok_and(|kind| kind.is_dir()) {
                    pending.push(path);
                } else if let Some(name) = entry.file_name().to_str() {
                    let is_tmp_ext = Path::new(name)
                        .extension()
                        .is_some_and(|ext| ext.eq_ignore_ascii_case("tmp"));
                    assert!(
                        !is_tmp_ext && !name.contains(".tmp."),
                        "orphaned temporary file detected: {}",
                        path.display()
                    );
                }
            }
        }
    }

    #[tokio::test]
    async fn http_and_mcp_compete_on_same_entity_over_shared_core_bridge() {
        let vault_dir = unique_temp_vault("http-vs-mcp");
        let (bridge, router) = setup_shared_server(&vault_dir);
        let entity_id = "4wElC0mE1a";

        // Both HTTP and MCP read rev1 of the same entity.
        let (http_get_status, http_entity) = send_http_json(
            &router,
            Method::GET,
            &format!("/api/entities/{entity_id}"),
            None,
        )
        .await;
        assert_eq!(http_get_status, StatusCode::OK);
        let rev1 = http_entity["revision"]
            .as_str()
            .expect("HTTP GET revision")
            .to_owned();

        let mcp_entity_resp =
            call_mcp_tool(&router, 1, "get_entity", json!({ "entityId": entity_id })).await;
        assert_eq!(mcp_entity_resp["result"]["isError"], json!(false));
        assert_eq!(
            mcp_entity_resp["result"]["structuredContent"]["revision"],
            json!(rev1)
        );

        // 1. HTTP writes first (rev1 -> rev2); competing MCP write with rev1 gets structured isError conflict.
        let mut http_file = http_entity["file"].clone();
        http_file["entity"]["blocks"]
            .as_array_mut()
            .expect("blocks")
            .push(text_block_json("b1HtTp", "Committed by HTTP client"));
        let (http_save_status, http_saved) = send_http_json(
            &router,
            Method::POST,
            "/api/entities/save",
            Some(json!({ "file": http_file, "expectedRevision": rev1 })),
        )
        .await;
        assert_eq!(http_save_status, StatusCode::OK);
        let rev2 = http_saved["revision"]
            .as_str()
            .expect("HTTP save revision")
            .to_owned();
        assert_ne!(rev2, rev1);
        let disk_after_http = fs::read(vault_dir.join("Welcome to Stratomicon.nom")).expect("disk");
        let seq_after_http = bridge.lock_core().expect("lock").current_event_seq();

        let mut stale_mcp_file = mcp_entity_resp["result"]["structuredContent"]["file"].clone();
        stale_mcp_file["entity"]["blocks"]
            .as_array_mut()
            .expect("blocks")
            .push(text_block_json("b2McP0", "Stale MCP overwrite"));
        let mcp_conflict = call_mcp_tool(
            &router,
            2,
            "save_entity",
            json!({ "file": stale_mcp_file, "expectedRevision": rev1 }),
        )
        .await;
        assert_eq!(mcp_conflict["result"]["isError"], json!(true));
        assert_eq!(
            mcp_conflict["result"]["structuredContent"]["code"],
            json!("revision_conflict")
        );
        assert_eq!(
            mcp_conflict["result"]["structuredContent"]["expectedRevision"],
            json!(rev1)
        );
        assert_eq!(
            mcp_conflict["result"]["structuredContent"]["currentRevision"],
            json!(rev2)
        );
        assert_eq!(
            fs::read(vault_dir.join("Welcome to Stratomicon.nom")).expect("disk intact"),
            disk_after_http
        );
        assert_eq!(
            bridge.lock_core().expect("lock").current_event_seq(),
            seq_after_http,
            "rejected MCP save must emit zero events"
        );
        assert_no_tmp_files(&vault_dir);

        // 2. MCP re-reads rev2 and writes rev3; competing HTTP write with rev2 gets HTTP 409 Conflict.
        let mut mcp_v3_file = http_saved["file"].clone();
        mcp_v3_file["entity"]["blocks"]
            .as_array_mut()
            .expect("blocks")
            .push(text_block_json("b3McP1", "Committed by MCP agent"));
        let mcp_saved = call_mcp_tool(
            &router,
            3,
            "save_entity",
            json!({ "file": mcp_v3_file, "expectedRevision": rev2 }),
        )
        .await;
        assert_eq!(mcp_saved["result"]["isError"], json!(false));
        let rev3 = mcp_saved["result"]["structuredContent"]["revision"]
            .as_str()
            .expect("MCP save revision")
            .to_owned();
        assert_ne!(rev3, rev2);
        let disk_after_mcp = fs::read(vault_dir.join("Welcome to Stratomicon.nom")).expect("disk");
        let seq_after_mcp = bridge.lock_core().expect("lock").current_event_seq();

        let mut stale_http_file = http_saved["file"].clone();
        stale_http_file["entity"]["blocks"]
            .as_array_mut()
            .expect("blocks")
            .push(text_block_json("b4HtTp", "Stale HTTP overwrite"));
        let (http_conflict_status, http_conflict_body) = send_http_json(
            &router,
            Method::POST,
            "/api/entities/save",
            Some(json!({ "file": stale_http_file, "expectedRevision": rev2 })),
        )
        .await;
        assert_eq!(http_conflict_status, StatusCode::CONFLICT);
        assert_eq!(http_conflict_body["code"], json!("revision_conflict"));
        assert_eq!(http_conflict_body["expectedRevision"], json!(rev2));
        assert_eq!(http_conflict_body["currentRevision"], json!(rev3));
        assert_eq!(
            fs::read(vault_dir.join("Welcome to Stratomicon.nom")).expect("disk intact"),
            disk_after_mcp
        );
        assert_eq!(
            bridge.lock_core().expect("lock").current_event_seq(),
            seq_after_mcp,
            "rejected HTTP save must emit zero events"
        );

        let health = bridge.get_index_health().expect("index health");
        assert_eq!(health.status, IndexHealthStatus::Current.as_str());
        assert_no_tmp_files(&vault_dir);

        let _ = fs::remove_dir_all(&vault_dir);
    }

    #[tokio::test]
    async fn http_and_mcp_enforce_occ_on_structural_move_delete_and_external_deletion() {
        let vault_dir = unique_temp_vault("http-mcp-structural");
        let (_state, router) = setup_shared_server(&vault_dir);
        let entity_id = "4wElC0mE1a";

        let (_, initial) = send_http_json(
            &router,
            Method::GET,
            &format!("/api/entities/{entity_id}"),
            None,
        )
        .await;
        let rev1 = initial["revision"].as_str().expect("rev1").to_owned();

        // MCP advances content rev1 -> rev2.
        let mut mcp_updated = initial["file"].clone();
        mcp_updated["entity"]["blocks"]
            .as_array_mut()
            .expect("blocks")
            .push(text_block_json("b1StRc", "MCP block before move"));
        let mcp_save = call_mcp_tool(
            &router,
            10,
            "save_entity",
            json!({ "file": mcp_updated, "expectedRevision": rev1 }),
        )
        .await;
        assert_eq!(mcp_save["result"]["isError"], json!(false));
        let rev2 = mcp_save["result"]["structuredContent"]["revision"]
            .as_str()
            .expect("rev2")
            .to_owned();

        // HTTP move_entity and delete_entity with stale rev1 -> 409 Conflict; file remains at original path.
        let (move_status, move_body) = send_http_json(
            &router,
            Method::POST,
            "/api/entities/move",
            Some(json!({
                "entityId": entity_id,
                "newRelativePath": "moved/Welcome.nom",
                "expectedRevision": rev1
            })),
        )
        .await;
        assert_eq!(move_status, StatusCode::CONFLICT);
        assert_eq!(move_body["code"], json!("revision_conflict"));
        assert_eq!(move_body["expectedRevision"], json!(rev1));
        assert_eq!(move_body["currentRevision"], json!(rev2));
        assert!(vault_dir.join("Welcome to Stratomicon.nom").is_file());
        assert!(!vault_dir.join("moved/Welcome.nom").exists());

        let (del_status, del_body) = send_http_json(
            &router,
            Method::POST,
            "/api/entities/delete",
            Some(json!({ "entityId": entity_id, "expectedRevision": rev1 })),
        )
        .await;
        assert_eq!(del_status, StatusCode::CONFLICT);
        assert_eq!(del_body["code"], json!("revision_conflict"));
        assert_eq!(del_body["expectedRevision"], json!(rev1));
        assert_eq!(del_body["currentRevision"], json!(rev2));
        assert!(vault_dir.join("Welcome to Stratomicon.nom").is_file());

        // MCP move_entity with stale rev1 -> isError: true with revision_conflict.
        let mcp_move_conflict = call_mcp_tool(
            &router,
            11,
            "move_entity",
            json!({
                "entityId": entity_id,
                "newRelativePath": "moved/Welcome.nom",
                "expectedRevision": rev1
            }),
        )
        .await;
        assert_eq!(mcp_move_conflict["result"]["isError"], json!(true));
        assert_eq!(
            mcp_move_conflict["result"]["structuredContent"]["code"],
            json!("revision_conflict")
        );
        assert_eq!(
            mcp_move_conflict["result"]["structuredContent"]["currentRevision"],
            json!(rev2)
        );

        // HTTP move_entity with current rev2 -> succeeds.
        let (move_ok_status, relocated_response) = send_http_json(
            &router,
            Method::POST,
            "/api/entities/move",
            Some(json!({
                "entityId": entity_id,
                "newRelativePath": "moved/Welcome.nom",
                "expectedRevision": rev2
            })),
        )
        .await;
        assert_eq!(move_ok_status, StatusCode::OK);
        let rev_after_move = relocated_response["revision"]
            .as_str()
            .expect("rev")
            .to_owned();
        assert!(vault_dir.join("moved/Welcome.nom").is_file());

        // Externally delete moved/Welcome.nom -> both HTTP and MCP surface currentRevision: null.
        fs::remove_file(vault_dir.join("moved/Welcome.nom")).expect("delete externally");
        let (http_del_conflict_status, http_del_conflict_body) = send_http_json(
            &router,
            Method::POST,
            "/api/entities/save",
            Some(json!({ "file": relocated_response["file"], "expectedRevision": rev_after_move })),
        )
        .await;
        assert_eq!(http_del_conflict_status, StatusCode::CONFLICT);
        assert_eq!(http_del_conflict_body["code"], json!("revision_conflict"));
        assert_eq!(
            http_del_conflict_body["expectedRevision"],
            json!(rev_after_move)
        );
        assert_eq!(http_del_conflict_body["currentRevision"], Value::Null);

        let mcp_del_conflict = call_mcp_tool(
            &router,
            12,
            "save_entity",
            json!({ "file": relocated_response["file"], "expectedRevision": rev_after_move }),
        )
        .await;
        assert_eq!(mcp_del_conflict["result"]["isError"], json!(true));
        assert_eq!(
            mcp_del_conflict["result"]["structuredContent"]["code"],
            json!("revision_conflict")
        );
        assert_eq!(
            mcp_del_conflict["result"]["structuredContent"]["expectedRevision"],
            json!(rev_after_move)
        );
        assert_eq!(
            mcp_del_conflict["result"]["structuredContent"]["currentRevision"],
            Value::Null
        );
        assert!(!vault_dir.join("moved/Welcome.nom").exists());
        assert_no_tmp_files(&vault_dir);

        let _ = fs::remove_dir_all(&vault_dir);
    }

    #[test]
    fn barrier_synchronized_core_bridge_threads_across_api_and_mcp_sources_converge_cleanly() {
        const WORKER_COUNT: usize = 8;

        let vault_dir = unique_temp_vault("core-bridge-barrier");
        let (bridge, _router) = setup_shared_server(&vault_dir);
        let entity_id = "4wElC0mE1a";

        let initial = bridge.get_entity(entity_id).expect("read seeded entity");
        let initial_blocks = initial.file.entity.blocks.len();
        let rev1 = initial.revision.clone();
        let barrier = Arc::new(Barrier::new(WORKER_COUNT));
        let mut handles = Vec::with_capacity(WORKER_COUNT);

        for worker_index in 0..WORKER_COUNT {
            let source = if worker_index % 2 == 0 {
                MutationSource::Api
            } else {
                MutationSource::Mcp
            };
            let worker_bridge = bridge.with_source(source);
            let barrier_ref = Arc::clone(&barrier);
            handles.push(thread::spawn(move || {
                let snapshot = worker_bridge.get_entity(entity_id).expect("worker read");
                let mut next_file = snapshot.file;
                next_file.entity.blocks.push(
                    serde_json::from_value(text_block_json(
                        &format!("b{worker_index}BrDg"),
                        &format!("CoreBridge worker {worker_index}"),
                    ))
                    .expect("block dto"),
                );

                barrier_ref.wait();
                let result = worker_bridge.save_entity(next_file, &snapshot.revision);
                (worker_index, result)
            }));
        }

        let mut winners = Vec::new();
        let mut losers = Vec::new();
        for handle in handles {
            let (worker_index, result) = handle.join().expect("thread must not panic");
            match result {
                Ok(saved) => winners.push((worker_index, saved.revision)),
                Err(CoreBridgeError::Core(CoreError::RevisionConflict {
                    current_revision,
                    expected_revision,
                    ..
                })) => {
                    losers.push((worker_index, expected_revision, current_revision));
                }
                Err(other) => {
                    assert!(
                        matches!(
                            other,
                            CoreBridgeError::Core(CoreError::RevisionConflict { .. })
                        ),
                        "unexpected CoreBridge error: {other:?}"
                    );
                }
            }
        }

        assert_eq!(winners.len(), 1, "exactly one CoreBridge writer must win");
        assert_eq!(losers.len(), WORKER_COUNT - 1);
        let winning_rev = winners[0].1.clone();
        for (_, expected_rev, current_rev) in &losers {
            assert_eq!(expected_rev, &rev1);
            assert_eq!(current_rev.as_deref(), Some(winning_rev.as_str()));
        }

        // Sequentially re-read and save each losing worker's block through CoreBridge.
        for (worker_index, _, _) in losers {
            let latest = bridge.get_entity(entity_id).expect("reread latest");
            let mut next_file = latest.file;
            next_file.entity.blocks.push(
                serde_json::from_value(text_block_json(
                    &format!("b{worker_index}BrDg"),
                    &format!("CoreBridge worker {worker_index}"),
                ))
                .expect("block dto"),
            );
            let _ = bridge
                .save_entity(next_file, &latest.revision)
                .expect("retry save with fresh revision");
        }

        let final_entity = bridge.get_entity(entity_id).expect("final read");
        assert_eq!(
            final_entity.file.entity.blocks.len(),
            initial_blocks + WORKER_COUNT
        );
        let block_ids: BTreeSet<String> = final_entity
            .file
            .entity
            .blocks
            .iter()
            .map(|block| block.id.clone())
            .collect();
        for worker_index in 0..WORKER_COUNT {
            assert!(block_ids.contains(&format!("b{worker_index}BrDg")));
        }

        let disk_bytes = fs::read(vault_dir.join("Welcome to Stratomicon.nom")).expect("read disk");
        assert_eq!(
            Revision::from_bytes(&disk_bytes).as_str(),
            final_entity.revision
        );
        assert_eq!(
            bridge.get_index_health().expect("health").status,
            IndexHealthStatus::Current.as_str()
        );
        assert_no_tmp_files(&vault_dir);

        let _ = fs::remove_dir_all(&vault_dir);
    }
}
