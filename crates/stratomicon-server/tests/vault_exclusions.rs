// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Integration tests for server-enforced vault path exclusions (`core.excluded_paths`) across
//! MCP `2026-07-28` tools, resources, prompts, HTTP file routes, and embedded HTTP config lock.

#![forbid(unsafe_code)]

#[cfg(test)]
mod tests {
    use std::fs;
    use std::path::{Path, PathBuf};
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::sync::{Arc, Mutex};
    use std::time::{SystemTime, UNIX_EPOCH};

    use axum::body::Body;
    use axum::http::{header, Method, Request, StatusCode};
    use axum::Router;
    use http_body_util::BodyExt;
    use serde_json::{json, Map as JsonMap, Value};
    use stratomicon_core::{
        CoreApi, HistoryListRequest, OpenedVaultFile, RuntimeMode, SettingsBucket, SettingsScope,
        SettingsValue, SettingsWriteOptions, LOCAL_SETTINGS_FILE_NAME,
    };
    use stratomicon_server::{build_router, ServerHostMode, ServerState, MCP_PROTOCOL_VERSION};
    use tower::ServiceExt;

    static TEST_SEQ: AtomicU64 = AtomicU64::new(0);

    struct TempDir {
        root: PathBuf,
    }

    impl TempDir {
        fn new(label: &str) -> Self {
            let nanos = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .map_or(0, |duration| duration.as_nanos());
            let seq = TEST_SEQ.fetch_add(1, Ordering::Relaxed);
            let root = std::env::temp_dir().join(format!(
                "stratomicon-server-excl-{label}-{}-{nanos}-{seq}",
                std::process::id()
            ));
            fs::create_dir_all(&root).expect("create temp dir");
            Self { root }
        }

        fn join(&self, segment: &str) -> PathBuf {
            self.root.join(segment)
        }
    }

    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.root);
        }
    }

    fn core_plugins_dir() -> PathBuf {
        PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("..")
            .join("..")
            .join("plugins")
            .join("core")
    }

    fn seed_nom(root: &Path, relative_path: &str, entity_id: &str, content: &str) {
        let full = root.join(relative_path);
        if let Some(parent) = full.parent() {
            fs::create_dir_all(parent).expect("create parents");
        }
        let source = format!(
            "NOM 1.0.0\n\ndocument {entity_id} 2026-12-01T10:00:00Z {{\n    text b10001 2026-12-01T10:00:00Z {{\n        content \"{content}\"\n    }}\n}}\n"
        );
        fs::write(&full, source).expect("write nom");
    }

    fn seed_text(root: &Path, relative_path: &str, content: &str) {
        let full = root.join(relative_path);
        if let Some(parent) = full.parent() {
            fs::create_dir_all(parent).expect("create parents");
        }
        fs::write(&full, content).expect("write text");
    }

    fn setup_core_with_exclusions(workspace: &TempDir) -> (Arc<Mutex<CoreApi>>, String, String) {
        let settings_path = workspace.join(LOCAL_SETTINGS_FILE_NAME);
        let vault_root = workspace.join("vault");
        fs::create_dir_all(&vault_root).expect("create vault");

        seed_nom(
            &vault_root,
            "Public.nom",
            "4mcpPub001",
            "Public MCP content",
        );
        seed_nom(
            &vault_root,
            "Notizen/Private.nom",
            "4mcpPrv001",
            "TopSecretDiaryEntry",
        );
        seed_text(&vault_root, "AGENTS.md", "Hidden agent rules");
        seed_text(&vault_root, "Agents/instructions.md", "Hidden agent prompt");

        let mut core = CoreApi::new(RuntimeMode::LocalVault);
        core.configure_core_plugins_dir(&core_plugins_dir())
            .expect("load core plugins");
        core.configure_settings_path(&settings_path)
            .expect("configure settings");
        let _ = core
            .open_vault(vault_root.to_str().expect("utf8"), false)
            .expect("open vault");

        // Create a history snapshot for AGENTS.md BEFORE excluding it.
        let initial_agents_rev = match core
            .open_vault_file("AGENTS.md", None)
            .expect("open AGENTS.md before exclusion")
        {
            OpenedVaultFile::RawText { revision, .. } => Some(revision),
            _ => None,
        }
        .expect("expected RawText for AGENTS.md");
        let saved_agents = core
            .save_raw_text_file(
                "AGENTS.md",
                "Updated hidden agent rules",
                &initial_agents_rev,
            )
            .expect("create history entry before exclusion");
        let secret_history_id = core
            .list_document_history(&HistoryListRequest {
                limit: Some(10),
                relative_path: Some("AGENTS.md".to_owned()),
                ..HistoryListRequest::default()
            })
            .expect("list history")
            .entries[0]
            .entry_id
            .clone();

        core.settings_set(
            &SettingsScope::global("core").expect("core scope"),
            "excluded_paths",
            SettingsValue::StringList(vec![
                "Agents/".to_owned(),
                "AGENTS.md".to_owned(),
                "Notizen/".to_owned(),
            ]),
            SettingsWriteOptions::new(SettingsBucket::Device),
        )
        .expect("set vault exclusions");

        (
            Arc::new(Mutex::new(core)),
            secret_history_id,
            saved_agents.revision,
        )
    }

    async fn send_json(
        router: &Router,
        method: Method,
        uri: &str,
        body: Option<Value>,
    ) -> (StatusCode, Value) {
        let mut builder = Request::builder()
            .method(method)
            .uri(uri)
            .header(header::HOST, "127.0.0.1:41937")
            .header(header::ACCEPT, "application/json");
        let request = if let Some(json_body) = body {
            builder = builder.header(header::CONTENT_TYPE, "application/json");
            builder
                .body(Body::from(json_body.to_string()))
                .expect("build json request")
        } else {
            builder.body(Body::empty()).expect("build empty request")
        };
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
        let parsed = if bytes.is_empty() {
            Value::Null
        } else {
            serde_json::from_slice(&bytes)
                .unwrap_or_else(|_| Value::String(String::from_utf8_lossy(&bytes).into_owned()))
        };
        (status, parsed)
    }

    async fn post_mcp(
        router: &Router,
        id: u64,
        method: &str,
        mcp_name: Option<&str>,
        mut params: JsonMap<String, Value>,
    ) -> (StatusCode, Value) {
        params.insert(
            "_meta".to_owned(),
            json!({
                "io.modelcontextprotocol/protocolVersion": MCP_PROTOCOL_VERSION,
                "io.modelcontextprotocol/clientCapabilities": {},
                "io.modelcontextprotocol/clientInfo": {
                    "name": "exclusion-test-client",
                    "version": "1.0.0"
                }
            }),
        );
        let payload = json!({
            "jsonrpc": "2.0",
            "id": id,
            "method": method,
            "params": Value::Object(params),
        });
        let mut builder = Request::builder()
            .method(Method::POST)
            .uri("/mcp")
            .header(header::HOST, "127.0.0.1:41937")
            .header(header::CONTENT_TYPE, "application/json")
            .header(header::ACCEPT, "application/json, text/event-stream")
            .header("mcp-protocol-version", MCP_PROTOCOL_VERSION)
            .header("mcp-method", method);
        if let Some(name) = mcp_name {
            builder = builder.header("mcp-name", name);
        }
        let response = router
            .clone()
            .oneshot(
                builder
                    .body(Body::from(payload.to_string()))
                    .expect("build mcp request"),
            )
            .await
            .expect("mcp oneshot");
        let status = response.status();
        let bytes = response
            .into_body()
            .collect()
            .await
            .expect("collect mcp body")
            .to_bytes();
        (
            status,
            serde_json::from_slice(&bytes).expect("valid mcp json"),
        )
    }

    async fn call_mcp_tool(router: &Router, id: u64, name: &str, arguments: Value) -> Value {
        let mut params = JsonMap::new();
        params.insert("name".to_owned(), Value::String(name.to_owned()));
        params.insert("arguments".to_owned(), arguments);
        let (status, body) = post_mcp(router, id, "tools/call", Some(name), params).await;
        assert_eq!(status, StatusCode::OK, "tool `{name}` failed: {body}");
        body
    }

    #[tokio::test]
    async fn mcp_tools_resources_and_prompts_enforce_vault_exclusions() {
        let workspace = TempDir::new("mcp-enforce");
        let (shared_core, secret_history_id, agents_revision) =
            setup_core_with_exclusions(&workspace);
        let state = ServerState::from_shared_core_with_mode(
            Arc::clone(&shared_core),
            ServerHostMode::Embedded,
        );
        let router = build_router(state);

        // Discovery tools omit Notizen/, Agents/, and AGENTS.md completely.
        let files_res = call_mcp_tool(&router, 1, "list_vault_files", json!({})).await;
        let files_json = files_res["result"]["structuredContent"].to_string();
        assert!(files_json.contains("Public.nom"));
        assert!(!files_json.contains("Notizen"));
        assert!(!files_json.contains("AGENTS.md"));
        assert!(!files_json.contains("Agents"));

        let folders_res = call_mcp_tool(&router, 2, "list_folders", json!({})).await;
        assert_eq!(
            folders_res["result"]["structuredContent"]["folders"],
            json!([])
        );

        let entities_res = call_mcp_tool(&router, 3, "list_entities", json!({})).await;
        let entities_json = entities_res["result"]["structuredContent"].to_string();
        assert!(entities_json.contains("4mcpPub001"));
        assert!(!entities_json.contains("4mcpPrv001"));

        let fts_res = call_mcp_tool(
            &router,
            4,
            "list_entities",
            json!({ "searchQuery": "TopSecretDiaryEntry" }),
        )
        .await;
        assert_eq!(
            fts_res["result"]["structuredContent"]["entities"],
            json!([])
        );

        let query_res = call_mcp_tool(
            &router,
            40,
            "query_vault",
            json!({ "filter": { "kind": "path_prefix", "prefix": "Notizen" } }),
        )
        .await;
        assert_eq!(query_res["result"]["structuredContent"]["items"], json!([]));

        // Direct MCP tool read/write/history probes fail closed with path_excluded / not_found.
        let open_excluded = call_mcp_tool(
            &router,
            5,
            "open_vault_file",
            json!({ "relativePath": "Notizen/Private.nom" }),
        )
        .await;
        assert_eq!(open_excluded["result"]["isError"], json!(true));
        assert_eq!(
            open_excluded["result"]["structuredContent"]["code"],
            json!("path_excluded")
        );

        let open_agents = call_mcp_tool(
            &router,
            6,
            "open_vault_file",
            json!({ "relativePath": "AGENTS.md" }),
        )
        .await;
        assert_eq!(open_agents["result"]["isError"], json!(true));
        assert_eq!(
            open_agents["result"]["structuredContent"]["code"],
            json!("path_excluded")
        );

        let get_excluded_entity = call_mcp_tool(
            &router,
            7,
            "get_entity",
            json!({ "entityId": "4mcpPrv001" }),
        )
        .await;
        assert_eq!(get_excluded_entity["result"]["isError"], json!(true));
        assert_eq!(
            get_excluded_entity["result"]["structuredContent"]["code"],
            json!("entity_not_found")
        );

        let create_blocked = call_mcp_tool(
            &router,
            8,
            "create_entity",
            json!({
                "directive": "document",
                "relativePath": "Notizen/Injected.nom",
                "title": "Injected"
            }),
        )
        .await;
        assert_eq!(create_blocked["result"]["isError"], json!(true));
        assert_eq!(
            create_blocked["result"]["structuredContent"]["code"],
            json!("path_excluded")
        );

        let save_blocked = call_mcp_tool(
            &router,
            9,
            "save_raw_text_file",
            json!({
                "relativePath": "AGENTS.md",
                "content": "hijack",
                "expectedRevision": agents_revision
            }),
        )
        .await;
        assert_eq!(save_blocked["result"]["isError"], json!(true));
        assert_eq!(
            save_blocked["result"]["structuredContent"]["code"],
            json!("path_excluded")
        );

        let history_list = call_mcp_tool(&router, 10, "list_document_history", json!({})).await;
        assert_eq!(
            history_list["result"]["structuredContent"]["entries"],
            json!([])
        );

        let history_snapshot = call_mcp_tool(
            &router,
            11,
            "get_history_snapshot",
            json!({ "entryId": secret_history_id }),
        )
        .await;
        assert_eq!(history_snapshot["result"]["isError"], json!(true));
        assert_eq!(
            history_snapshot["result"]["structuredContent"]["code"],
            json!("history_entry_not_found")
        );

        // MCP resources/list omits excluded entities; resources/read returns -32602 + data.uri.
        let (list_status, list_resources) =
            post_mcp(&router, 12, "resources/list", None, JsonMap::new()).await;
        assert_eq!(list_status, StatusCode::OK);
        let resources_str = list_resources["result"]["resources"].to_string();
        assert!(resources_str.contains("stratomicon://entities/4mcpPub001"));
        assert!(!resources_str.contains("4mcpPrv001"));

        for blocked_uri in [
            "stratomicon://files/Notizen/Private.nom",
            "stratomicon://files/AGENTS.md",
            "stratomicon://entities/4mcpPrv001",
        ] {
            let mut params = JsonMap::new();
            params.insert("uri".to_owned(), Value::String(blocked_uri.to_owned()));
            let (_, read_res) =
                post_mcp(&router, 13, "resources/read", Some(blocked_uri), params).await;
            assert_eq!(read_res["error"]["code"], json!(-32602));
            assert_eq!(read_res["error"]["data"]["uri"], json!(blocked_uri));
        }

        // MCP prompts/get rejects excluded entity IDs with -32602.
        let mut prompt_params = JsonMap::new();
        prompt_params.insert("name".to_owned(), json!("summarize_entity"));
        prompt_params.insert("arguments".to_owned(), json!({ "entity_id": "4mcpPrv001" }));
        let (_, prompt_res) = post_mcp(
            &router,
            14,
            "prompts/get",
            Some("summarize_entity"),
            prompt_params,
        )
        .await;
        assert_eq!(prompt_res["error"]["code"], json!(-32602));

        // HTTP raw binary file route returns 403 path_excluded.
        let (raw_status, raw_body) =
            send_json(&router, Method::GET, "/api/files/raw/AGENTS.md", None).await;
        assert_eq!(raw_status, StatusCode::FORBIDDEN);
        assert_eq!(raw_body["code"], json!("path_excluded"));
    }

    #[tokio::test]
    async fn embedded_http_blocks_excluded_paths_mutations_while_standalone_allows_them() {
        let workspace = TempDir::new("embedded-lock");
        let (shared_core, _, _) = setup_core_with_exclusions(&workspace);

        let embedded_router = build_router(ServerState::from_shared_core_with_mode(
            Arc::clone(&shared_core),
            ServerHostMode::Embedded,
        ));

        // Embedded HTTP rejects POST /api/settings/* and /api/plugins/settings/* mutating core.excluded_paths or resetting global:core.
        let blocked_requests = [
            (
                "/api/settings/set",
                json!({
                    "scope": { "kind": "global", "name": "core" },
                    "key": "excluded_paths",
                    "value": [],
                    "bucket": "device"
                }),
            ),
            (
                "/api/settings/set-batch",
                json!({
                    "scope": { "kind": "global", "name": "core" },
                    "bucket": "vault_shared",
                    "entries": [{ "key": "excluded_paths", "value": ["Other/"] }]
                }),
            ),
            (
                "/api/settings/remove",
                json!({
                    "scope": { "kind": "global", "name": "core" },
                    "key": "excluded_paths",
                    "bucket": "device"
                }),
            ),
            (
                "/api/settings/reset-scope",
                json!({
                    "scope": { "kind": "global", "name": "core" },
                    "bucket": "device"
                }),
            ),
            (
                "/api/plugins/settings/set",
                json!({
                    "pluginId": "app-docs",
                    "scope": { "kind": "global", "name": "core" },
                    "key": "excluded_paths",
                    "value": [],
                    "bucket": "device"
                }),
            ),
            (
                "/api/plugins/settings/set-batch",
                json!({
                    "pluginId": "app-docs",
                    "scope": { "kind": "global", "name": "core" },
                    "bucket": "device",
                    "entries": [{ "key": "excluded_paths", "remove": true }]
                }),
            ),
            (
                "/api/plugins/settings/remove",
                json!({
                    "pluginId": "app-docs",
                    "scope": { "kind": "global", "name": "core" },
                    "key": "excluded_paths",
                    "bucket": "device"
                }),
            ),
        ];

        for (path, payload) in blocked_requests {
            let (status, body) =
                send_json(&embedded_router, Method::POST, path, Some(payload)).await;
            assert_eq!(status, StatusCode::CONFLICT, "expected 409 for {path}");
            assert_eq!(
                body["code"],
                json!("vault_exclusions_locked_by_app"),
                "expected lock code for {path}"
            );
        }

        // Unrelated global:editor write succeeds in embedded mode.
        let (unrelated_status, _) = send_json(
            &embedded_router,
            Method::POST,
            "/api/settings/set",
            Some(json!({
                "scope": { "kind": "global", "name": "editor" },
                "key": "tab_width",
                "value": 2,
                "bucket": "device"
            })),
        )
        .await;
        assert_eq!(unrelated_status, StatusCode::OK);

        // Standalone mode permits setting core.excluded_paths over HTTP.
        let standalone_router = build_router(ServerState::from_shared_core_with_mode(
            Arc::clone(&shared_core),
            ServerHostMode::Standalone,
        ));
        let (standalone_status, _) = send_json(
            &standalone_router,
            Method::POST,
            "/api/settings/set",
            Some(json!({
                "scope": { "kind": "global", "name": "core" },
                "key": "excluded_paths",
                "value": ["Notizen/"],
                "bucket": "device"
            })),
        )
        .await;
        assert_eq!(standalone_status, StatusCode::OK);
    }
}
