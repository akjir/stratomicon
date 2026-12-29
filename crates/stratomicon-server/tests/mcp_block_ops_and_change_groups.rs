// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! End-to-end MCP `2026-07-28` and HTTP REST integration tests for fine-grained block/field
//! operations (`append_block`, `insert_block_after`, `update_block`, `move_block`, `delete_block`,
//! `set_entity_field`, `remove_entity_field`) and bounded change groups (`begin_change_group`,
//! `get_change_group`, `finish_change_group`, `cancel_change_group`).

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
            "stratomicon-server-step12-{label}-{}-{nanos}-{sequence}",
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
                "name": "stratomicon-step12-test",
                "version": "1.0.0"
            }
        })
    }

    fn call_mcp_tool(state: &ServerState, id: i64, name: &str, arguments: Value) -> Value {
        let mut params = JsonMap::new();
        params.insert("_meta".to_owned(), mcp_meta());
        params.insert("name".to_owned(), json!(name));
        params.insert("arguments".to_owned(), arguments);
        let request = json!({
            "jsonrpc": "2.0",
            "id": id,
            "method": "tools/call",
            "params": params
        });
        let payload = match handle_mcp_value(state, request) {
            McpOutcome::Response { payload, .. } => Some(payload),
            McpOutcome::NoResponse => None,
        };
        assert!(payload.is_some(), "expected response for MCP tool `{name}`");
        payload.expect("expected response for MCP tool")
    }

    fn open_state_with_plugins(vault_dir: &Path) -> ServerState {
        let state = ServerState::new(RuntimeMode::LocalVault);
        state
            .configure_core_plugins_dir(&core_plugins_dir())
            .expect("configure core plugins");
        state
            .open_vault(Some(vault_dir.to_str().expect("utf8")), false)
            .expect("open vault");
        state
    }

    #[test]
    fn mcp_end_to_end_block_operations_occ_conflicts_and_change_groups() {
        let vault_dir = unique_temp_vault("mcp-e2e");
        let state = open_state_with_plugins(&vault_dir);

        // Create target document via MCP.
        let created = call_mcp_tool(
            &state,
            1,
            "create_entity",
            json!({
                "directive": "document",
                "title": "Agent Note",
                "relativePath": "notes/agent-note.nom",
                "fields": [
                    { "name": "doc_spec", "arguments": [{ "kind": "bare", "value": "0.1.0" }] }
                ],
                "blocks": [
                    {
                        "directive": "text",
                        "id": "b1",
                        "children": [
                            { "kind": "field", "name": "body", "arguments": [{ "kind": "quoted", "value": "First" }] }
                        ]
                    }
                ]
            }),
        );
        assert_eq!(created["result"]["isError"], json!(false));
        let entity_id = created["result"]["structuredContent"]["file"]["entity"]["id"]
            .as_str()
            .expect("entity id")
            .to_owned();
        let rev0 = created["result"]["structuredContent"]["revision"]
            .as_str()
            .expect("revision")
            .to_owned();

        // Begin a live change group via MCP.
        let group_resp = call_mcp_tool(
            &state,
            2,
            "begin_change_group",
            json!({
                "title": "MCP structured edit batch",
                "description": "Append, insert, update, move, delete, and patch fields",
                "origin": "mcp:assistant",
                "plannedCount": 7
            }),
        );
        assert_eq!(group_resp["result"]["isError"], json!(false));
        assert_eq!(
            group_resp["result"]["structuredContent"]["atomicMultiFile"],
            json!(false)
        );
        let group_id = group_resp["result"]["structuredContent"]["changeGroupId"]
            .as_str()
            .expect("changeGroupId")
            .to_owned();

        // 1. append_block (auto-generated ID).
        let append_resp = call_mcp_tool(
            &state,
            3,
            "append_block",
            json!({
                "entityId": entity_id,
                "expectedRevision": rev0,
                "changeGroupId": group_id,
                "block": {
                    "directive": "text",
                    "children": [
                        { "kind": "field", "name": "body", "arguments": [{ "kind": "quoted", "value": "Appended" }] }
                    ]
                }
            }),
        );
        assert_eq!(append_resp["result"]["isError"], json!(false));
        let rev1 = append_resp["result"]["structuredContent"]["revision"]
            .as_str()
            .expect("rev1")
            .to_owned();
        let appended_id = append_resp["result"]["structuredContent"]["affectedBlockId"]
            .as_str()
            .expect("generated id")
            .to_owned();

        // 2. insert_block_after.
        let insert_resp = call_mcp_tool(
            &state,
            4,
            "insert_block_after",
            json!({
                "entityId": entity_id,
                "expectedRevision": rev1,
                "afterBlockId": "b1",
                "changeGroupId": group_id,
                "block": {
                    "directive": "text",
                    "id": "bMid",
                    "children": [
                        { "kind": "field", "name": "body", "arguments": [{ "kind": "quoted", "value": "Middle" }] }
                    ]
                }
            }),
        );
        assert_eq!(insert_resp["result"]["isError"], json!(false));
        let rev2 = insert_resp["result"]["structuredContent"]["revision"]
            .as_str()
            .expect("rev2")
            .to_owned();

        // 3. update_block.
        let update_resp = call_mcp_tool(
            &state,
            5,
            "update_block",
            json!({
                "entityId": entity_id,
                "blockId": "bMid",
                "expectedRevision": rev2,
                "changeGroupId": group_id,
                "changes": {
                    "setFields": [
                        { "name": "body", "arguments": [{ "kind": "quoted", "value": "Middle edited" }] }
                    ]
                }
            }),
        );
        assert_eq!(update_resp["result"]["isError"], json!(false));
        let rev3 = update_resp["result"]["structuredContent"]["revision"]
            .as_str()
            .expect("rev3")
            .to_owned();

        // 4. move_block.
        let move_resp = call_mcp_tool(
            &state,
            6,
            "move_block",
            json!({
                "entityId": entity_id,
                "blockId": appended_id,
                "expectedRevision": rev3,
                "targetPosition": 0,
                "changeGroupId": group_id
            }),
        );
        assert_eq!(move_resp["result"]["isError"], json!(false));
        let rev4 = move_resp["result"]["structuredContent"]["revision"]
            .as_str()
            .expect("rev4")
            .to_owned();

        // 5. delete_block.
        let delete_resp = call_mcp_tool(
            &state,
            7,
            "delete_block",
            json!({
                "entityId": entity_id,
                "blockId": "bMid",
                "expectedRevision": rev4,
                "changeGroupId": group_id
            }),
        );
        assert_eq!(delete_resp["result"]["isError"], json!(false));
        let rev5 = delete_resp["result"]["structuredContent"]["revision"]
            .as_str()
            .expect("rev5")
            .to_owned();

        // 6. set_entity_field.
        let set_field_resp = call_mcp_tool(
            &state,
            8,
            "set_entity_field",
            json!({
                "entityId": entity_id,
                "expectedRevision": rev5,
                "field": "tags",
                "value": [{ "kind": "quoted", "value": "mcp-tag" }],
                "changeGroupId": group_id
            }),
        );
        assert_eq!(set_field_resp["result"]["isError"], json!(false));
        let rev6 = set_field_resp["result"]["structuredContent"]["revision"]
            .as_str()
            .expect("rev6")
            .to_owned();

        // 7. remove_entity_field.
        let remove_field_resp = call_mcp_tool(
            &state,
            9,
            "remove_entity_field",
            json!({
                "entityId": entity_id,
                "expectedRevision": rev6,
                "field": "tags",
                "changeGroupId": group_id
            }),
        );
        assert_eq!(remove_field_resp["result"]["isError"], json!(false));
        let rev7 = remove_field_resp["result"]["structuredContent"]["revision"]
            .as_str()
            .expect("rev7")
            .to_owned();

        // Finish and inspect change group.
        let finish_resp = call_mcp_tool(
            &state,
            10,
            "finish_change_group",
            json!({ "changeGroupId": group_id }),
        );
        assert_eq!(finish_resp["result"]["isError"], json!(false));
        assert_eq!(
            finish_resp["result"]["structuredContent"]["status"],
            json!("completed")
        );
        assert_eq!(
            finish_resp["result"]["structuredContent"]["succeededCount"],
            json!(7)
        );
        assert_eq!(
            finish_resp["result"]["structuredContent"]["entries"]
                .as_array()
                .expect("entries")
                .len(),
            7
        );

        // Stale revision on MCP returns structured revision_conflict error envelope.
        let conflict_resp = call_mcp_tool(
            &state,
            11,
            "update_block",
            json!({
                "entityId": entity_id,
                "blockId": "b1",
                "expectedRevision": rev0,
                "changes": {
                    "setFields": [
                        { "name": "body", "arguments": [{ "kind": "quoted", "value": "Stale" }] }
                    ]
                }
            }),
        );
        assert_eq!(conflict_resp["result"]["isError"], json!(true));
        assert_eq!(
            conflict_resp["result"]["structuredContent"]["code"],
            json!("revision_conflict")
        );
        assert_eq!(
            conflict_resp["result"]["structuredContent"]["expectedRevision"],
            json!(rev0)
        );
        assert_eq!(
            conflict_resp["result"]["structuredContent"]["currentRevision"],
            json!(rev7)
        );

        // Cancelled change group rejects subsequent MCP mutations with change_group_cancelled.
        let cancel_group = call_mcp_tool(
            &state,
            12,
            "begin_change_group",
            json!({ "title": "Cancel test" }),
        );
        let cancel_group_id = cancel_group["result"]["structuredContent"]["changeGroupId"]
            .as_str()
            .expect("cancel group id")
            .to_owned();
        let cancelled = call_mcp_tool(
            &state,
            13,
            "cancel_change_group",
            json!({ "changeGroupId": cancel_group_id, "reason": "Aborted by user" }),
        );
        assert_eq!(cancelled["result"]["isError"], json!(false));
        assert_eq!(
            cancelled["result"]["structuredContent"]["status"],
            json!("cancelled")
        );
        let blocked = call_mcp_tool(
            &state,
            14,
            "delete_block",
            json!({
                "entityId": entity_id,
                "blockId": "b1",
                "expectedRevision": rev7,
                "changeGroupId": cancel_group_id
            }),
        );
        assert_eq!(blocked["result"]["isError"], json!(true));
        assert_eq!(
            blocked["result"]["structuredContent"]["code"],
            json!("change_group_cancelled")
        );

        // Verify get_entity reflects exact final state including bMid tombstone.
        let final_entity =
            call_mcp_tool(&state, 15, "get_entity", json!({ "entityId": entity_id }));
        assert_eq!(
            final_entity["result"]["structuredContent"]["file"]["deleted"][0]["blockId"],
            json!("bMid")
        );

        let _ = fs::remove_dir_all(&vault_dir);
    }

    #[tokio::test]
    async fn http_routes_execute_block_patches_and_change_groups_with_semantic_status_codes() {
        let vault_dir = unique_temp_vault("http-e2e");
        let state = open_state_with_plugins(&vault_dir);
        let router = build_router(state.clone());

        let created = state
            .core()
            .create_entity(stratomicon_protocol::CreateEntityRequestDto {
                attributes: std::collections::BTreeMap::new(),
                blocks: Vec::new(),
                directive: "document".to_owned(),
                fields: vec![stratomicon_protocol::NomFieldDto {
                    arguments: vec![stratomicon_protocol::NomArgTokenDto::Bare(
                        "0.1.0".to_owned(),
                    )],
                    name: "doc_spec".to_owned(),
                }],
                relative_path: Some("notes/http.nom".to_owned()),
                title: "http".to_owned(),
            })
            .expect("seed entity");

        let post_json = |path: &str, body: Value| {
            let router = router.clone();
            let path = path.to_owned();
            async move {
                let request = Request::builder()
                    .method(Method::POST)
                    .uri(&path)
                    .header(header::HOST, "127.0.0.1:3847")
                    .header(header::CONTENT_TYPE, "application/json")
                    .body(Body::from(body.to_string()))
                    .expect("build request");
                let response = router.oneshot(request).await.expect("oneshot");
                let status = response.status();
                let bytes = response
                    .into_body()
                    .collect()
                    .await
                    .expect("read body")
                    .to_bytes();
                let json: Value = serde_json::from_slice(&bytes).expect("parse json");
                (status, json)
            }
        };

        let (begin_status, begin_json) = post_json(
            "/api/change-groups/begin",
            json!({ "request": { "title": "HTTP batch", "dryRun": true } }),
        )
        .await;
        assert_eq!(begin_status, StatusCode::OK);
        let group_id = begin_json["changeGroupId"]
            .as_str()
            .expect("group id")
            .to_owned();

        // Dry-run append succeeds with HTTP 200 and leaves disk untouched.
        let (append_status, append_json) = post_json(
            "/api/entities/blocks/append",
            json!({
                "request": {
                    "entityId": created.file.entity.id,
                    "expectedRevision": created.revision,
                    "changeGroupId": group_id,
                    "block": {
                        "directive": "text",
                        "children": [
                            { "kind": "field", "name": "body", "arguments": [{ "kind": "quoted", "value": "Dry" }] }
                        ]
                    }
                }
            }),
        )
        .await;
        assert_eq!(append_status, StatusCode::OK);
        assert_eq!(append_json["dryRun"], json!(true));

        // Missing block on delete_block returns HTTP 404 with block_not_found.
        let (missing_status, missing_json) = post_json(
            "/api/entities/blocks/delete",
            json!({
                "request": {
                    "entityId": created.file.entity.id,
                    "expectedRevision": created.revision,
                    "blockId": "noSuchBlock"
                }
            }),
        )
        .await;
        assert_eq!(missing_status, StatusCode::NOT_FOUND);
        assert_eq!(missing_json["code"], json!("block_not_found"));

        // Inspect group via POST /api/change-groups/get.
        let (get_status, get_json) = post_json(
            "/api/change-groups/get",
            json!({ "changeGroupId": group_id }),
        )
        .await;
        assert_eq!(get_status, StatusCode::OK);
        assert_eq!(get_json["previewedCount"], json!(1));
        assert_eq!(get_json["succeededCount"], json!(0));

        let _ = fs::remove_dir_all(&vault_dir);
    }

    #[test]
    fn mcp_entity_and_block_tools_round_trip_and_patch_header_attributes() {
        let vault_dir = unique_temp_vault("mcp-header-attrs");
        let state = open_state_with_plugins(&vault_dir);

        // 1. create_entity accepts rule-blind entity and top-level block header attributes.
        let created_response = call_mcp_tool(
            &state,
            10,
            "create_entity",
            json!({
                "directive": "document",
                "title": "Pinned",
                "attributes": { "fixed": "all" },
                "fields": [
                    { "name": "doc_spec", "arguments": [{ "kind": "bare", "value": "0.1.0" }] }
                ],
                "blocks": [
                    {
                        "directive": "properties",
                        "id": "p1",
                        "attributes": { "fixed": "top" },
                        "children": [
                            { "kind": "field", "name": "status", "arguments": [{ "kind": "quoted", "value": "Open" }] }
                        ]
                    }
                ]
            }),
        );
        assert_eq!(created_response["result"]["isError"], json!(false));
        let created = &created_response["result"]["structuredContent"];
        let entity_id = created["file"]["entity"]["id"].as_str().expect("entity id");
        let rev1 = created["revision"].as_str().expect("rev1");
        assert_eq!(
            created["file"]["entity"]["attributes"]["fixed"],
            json!("all")
        );
        assert_eq!(
            created["file"]["entity"]["blocks"][0]["attributes"]["fixed"],
            json!("top")
        );
        assert!(created["rawNom"]
            .as_str()
            .expect("rawNom")
            .contains(" fixed=all {"));

        // 2. append_block persists header attributes on the new block.
        let appended_response = call_mcp_tool(
            &state,
            11,
            "append_block",
            json!({
                "entityId": entity_id,
                "expectedRevision": rev1,
                "block": {
                    "directive": "text",
                    "id": "b2",
                    "attributes": { "fixed": "bottom" },
                    "children": [
                        { "kind": "field", "name": "body", "arguments": [{ "kind": "quoted", "value": "Footer" }] }
                    ]
                }
            }),
        );
        assert_eq!(appended_response["result"]["isError"], json!(false));
        let appended = &appended_response["result"]["structuredContent"];
        let rev2 = appended["revision"].as_str().expect("rev2");
        assert_eq!(
            appended["affectedBlock"]["attributes"]["fixed"],
            json!("bottom")
        );

        // 3. update_block patches setAttributes and removeAttributes while keeping untouched keys.
        let updated_response = call_mcp_tool(
            &state,
            12,
            "update_block",
            json!({
                "entityId": entity_id,
                "expectedRevision": rev2,
                "blockId": "b2",
                "changes": {
                    "setAttributes": { "ext::pin": "v1" },
                    "removeAttributes": ["fixed"]
                }
            }),
        );
        assert_eq!(updated_response["result"]["isError"], json!(false));
        let updated = &updated_response["result"]["structuredContent"];
        assert_eq!(
            updated["affectedBlock"]["attributes"],
            json!({ "ext::pin": "v1" })
        );

        // 4. Nested sub-block attributes are rejected by closed schema.
        let bad_nested = call_mcp_tool(
            &state,
            13,
            "append_block",
            json!({
                "entityId": entity_id,
                "expectedRevision": updated["revision"].as_str().expect("rev3"),
                "block": {
                    "directive": "text",
                    "children": [
                        {
                            "kind": "sub_block",
                            "directive": "item",
                            "id": "s1",
                            "attributes": { "fixed": "top" },
                            "children": []
                        }
                    ]
                }
            }),
        );
        assert_eq!(bad_nested["result"]["isError"], json!(true));

        let _ = fs::remove_dir_all(&vault_dir);
    }
}
