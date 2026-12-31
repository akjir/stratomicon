// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Integration tests for hierarchical image XMP tag routes over HTTP REST, plugin-scoped HTTP
//! permission enforcement, `core.excluded_paths` guards, and MCP `2026-07-28` tools.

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
    use http_body_util::BodyExt;
    use serde_json::{json, Map as JsonMap, Value};
    use stratomicon_core::{
        CoreApi, RuntimeMode, SettingsBucket, SettingsScope, SettingsValue, SettingsWriteOptions,
        LOCAL_SETTINGS_FILE_NAME,
    };
    use stratomicon_library::crc32_ieee;
    use stratomicon_server::{
        build_router, handle_mcp_value, McpOutcome, ServerState, MCP_PROTOCOL_VERSION,
    };
    use tower::ServiceExt;

    static TEMP_DIR_SEQUENCE: AtomicU64 = AtomicU64::new(0);

    struct TempVaultGuard(PathBuf);

    impl TempVaultGuard {
        fn create(label: &str) -> Self {
            let nanos = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .map_or(0, |duration| duration.as_nanos());
            let sequence = TEMP_DIR_SEQUENCE.fetch_add(1, Ordering::Relaxed);
            let path = std::env::temp_dir().join(format!(
                "stratomicon-server-imgtags-{label}-{}-{nanos}-{sequence}",
                std::process::id()
            ));
            fs::create_dir_all(&path).expect("create temp vault dir");
            Self(path)
        }

        fn path(&self) -> &Path {
            &self.0
        }
    }

    impl Drop for TempVaultGuard {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    fn append_png_chunk(target: &mut Vec<u8>, chunk_type: [u8; 4], data: &[u8]) {
        let length = u32::try_from(data.len()).unwrap_or(0);
        target.extend_from_slice(&length.to_be_bytes());
        let crc_start = target.len();
        target.extend_from_slice(&chunk_type);
        target.extend_from_slice(data);
        let checksum = crc32_ieee(&target[crc_start..]);
        target.extend_from_slice(&checksum.to_be_bytes());
    }

    fn minimal_png_1x1() -> Vec<u8> {
        let mut output = Vec::with_capacity(96);
        output.extend_from_slice(&[0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A]);
        let mut ihdr = Vec::with_capacity(13);
        ihdr.extend_from_slice(&1_u32.to_be_bytes());
        ihdr.extend_from_slice(&1_u32.to_be_bytes());
        ihdr.extend_from_slice(&[8, 6, 0, 0, 0]);
        append_png_chunk(&mut output, *b"IHDR", &ihdr);
        let raw_scanline = [0_u8, 255, 0, 0, 255];
        let mut s1: u32 = 1;
        let mut s2: u32 = 0;
        for byte in raw_scanline {
            s1 = (s1 + u32::from(byte)) % 65_521;
            s2 = (s2 + s1) % 65_521;
        }
        let adler32 = (s2 << 16) | s1;
        let mut zlib = Vec::with_capacity(16);
        zlib.extend_from_slice(&[0x78, 0x01, 0x01, 0x05, 0x00, 0xFA, 0xFF]);
        zlib.extend_from_slice(&raw_scanline);
        zlib.extend_from_slice(&adler32.to_be_bytes());
        append_png_chunk(&mut output, *b"IDAT", &zlib);
        append_png_chunk(&mut output, *b"IEND", &[]);
        output
    }

    async fn send_json(
        router: &axum::Router,
        method: Method,
        uri: &str,
        body: Option<Value>,
    ) -> (StatusCode, Value) {
        let mut builder = Request::builder()
            .method(method)
            .uri(uri)
            .header(header::HOST, "127.0.0.1:3847");
        let payload = if let Some(json_body) = body {
            builder = builder.header(header::CONTENT_TYPE, "application/json");
            Body::from(json_body.to_string())
        } else {
            Body::empty()
        };
        let response = router
            .clone()
            .oneshot(builder.body(payload).expect("build request"))
            .await
            .expect("router oneshot");
        let status = response.status();
        let bytes = response
            .into_body()
            .collect()
            .await
            .expect("read body")
            .to_bytes();
        let parsed = serde_json::from_slice(&bytes).unwrap_or(Value::Null);
        (status, parsed)
    }

    fn call_mcp_tool(state: &ServerState, tool_name: &str, arguments: Value) -> Value {
        let mut params = JsonMap::new();
        params.insert("name".to_owned(), json!(tool_name));
        params.insert("arguments".to_owned(), arguments);
        params.insert(
            "_meta".to_owned(),
            json!({
                "io.modelcontextprotocol/protocolVersion": MCP_PROTOCOL_VERSION,
                "io.modelcontextprotocol/clientCapabilities": {},
                "io.modelcontextprotocol/clientInfo": {
                    "name": "img-tags-test",
                    "version": "1.0.0"
                }
            }),
        );
        let request = json!({
            "jsonrpc": "2.0",
            "id": 1,
            "method": "tools/call",
            "params": params
        });
        match handle_mcp_value(state, request) {
            McpOutcome::Response { payload, .. } => payload,
            McpOutcome::NoResponse => Value::Null,
        }
    }

    fn core_plugins_dir() -> PathBuf {
        PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("..")
            .join("..")
            .join("plugins")
            .join("core")
    }

    fn create_server_state_with_excluded(
        temp_root: &Path,
        vault_dir: &Path,
        excluded_dir: &str,
    ) -> ServerState {
        let mut core = CoreApi::new(RuntimeMode::LocalVault);
        core.configure_core_plugins_dir(&core_plugins_dir())
            .expect("load core plugins");
        core.configure_settings_path(&temp_root.join(LOCAL_SETTINGS_FILE_NAME))
            .expect("configure isolated settings path");
        core.open_vault(vault_dir.to_string_lossy().as_ref(), false)
            .expect("open vault");
        core.settings_set(
            &SettingsScope::global("core").expect("core scope"),
            "excluded_paths",
            SettingsValue::StringList(vec![excluded_dir.to_owned()]),
            SettingsWriteOptions::new(SettingsBucket::VaultShared),
        )
        .expect("configure excluded path");
        ServerState::from_shared_core(Arc::new(Mutex::new(core)))
    }

    #[tokio::test]
    async fn http_and_plugin_image_tag_routes_roundtrip_and_enforce_permissions_and_exclusions() {
        let temp_root = TempVaultGuard::create("http-roundtrip");
        let vault_dir = temp_root.path().join("vault");
        let photos_dir = vault_dir.join("Photos");
        let secret_dir = vault_dir.join("Private");
        fs::create_dir_all(&photos_dir).expect("create photos dir");
        fs::create_dir_all(&secret_dir).expect("create private dir");
        fs::write(photos_dir.join("sunset.png"), minimal_png_1x1()).expect("write sunset");
        fs::write(photos_dir.join("mountain.png"), minimal_png_1x1()).expect("write mountain");
        fs::write(secret_dir.join("hidden.png"), minimal_png_1x1()).expect("write hidden");

        let state = create_server_state_with_excluded(temp_root.path(), &vault_dir, "Private/");

        let router = build_router(state.clone());

        // Set tags via direct HTTP route.
        let (set_status, set_body) = send_json(
            &router,
            Method::POST,
            "/api/files/tags/set",
            Some(json!({
                "relativePath": "Photos/sunset.png",
                "tags": ["Travel/Europe/Italy", "#Nature/Sunset"]
            })),
        )
        .await;
        assert_eq!(set_status, StatusCode::OK, "set tags failed: {set_body}");
        assert_eq!(set_body["relativePath"], json!("Photos/sunset.png"));
        assert_eq!(set_body["source"], json!("sidecar"));
        assert_eq!(set_body["sidecarPath"], json!("Photos/sunset.png.xmp"));
        assert_eq!(
            set_body["tags"],
            json!(["Nature/Sunset", "Travel/Europe/Italy"])
        );

        // Paired .xmp sidecar must report isSidecar: true in GET /api/files.
        let (files_status, files_body) = send_json(&router, Method::GET, "/api/files", None).await;
        assert_eq!(files_status, StatusCode::OK);
        let sidecar_entry = files_body
            .as_array()
            .expect("files array")
            .iter()
            .find(|entry| entry["relativePath"] == json!("Photos/sunset.png.xmp"))
            .expect("sidecar entry must exist in file list");
        assert_eq!(sidecar_entry["isSidecar"], json!(true));

        // Get tags via HTTP.
        let (get_status, get_body) = send_json(
            &router,
            Method::POST,
            "/api/files/tags/get",
            Some(json!({ "relativePath": "Photos/sunset.png" })),
        )
        .await;
        assert_eq!(get_status, StatusCode::OK);
        assert_eq!(
            get_body["tags"],
            json!(["Nature/Sunset", "Travel/Europe/Italy"])
        );

        // Batch update adds tag to both photos and removes Nature/Sunset from sunset.png.
        let (batch_status, batch_body) = send_json(
            &router,
            Method::POST,
            "/api/files/tags/batch-update",
            Some(json!({
                "relativePaths": ["Photos/sunset.png", "Photos/mountain.png"],
                "addTags": ["Trips/2026"],
                "removeTags": ["Nature/Sunset"]
            })),
        )
        .await;
        assert_eq!(
            batch_status,
            StatusCode::OK,
            "batch update failed: {batch_body}"
        );
        assert_eq!(batch_body["updated"].as_array().expect("updated").len(), 2);
        assert_eq!(batch_body["failed"].as_array().expect("failed").len(), 0);

        // List tags with prefix filter returns rolled-up counts.
        let (list_status, list_body) = send_json(
            &router,
            Method::POST,
            "/api/files/tags/list",
            Some(json!({
                "filter": {
                    "folderPrefix": "Photos",
                    "tagPrefix": "Trips"
                }
            })),
        )
        .await;
        assert_eq!(list_status, StatusCode::OK);
        assert_eq!(list_body["files"].as_array().expect("files").len(), 2);
        let counts = list_body["tagCounts"].as_array().expect("tagCounts");
        assert!(counts
            .iter()
            .any(|item| item["key"] == json!("trips") && item["count"] == json!(2)));

        // Plugin routes enforce manifest permissions: app-log lacks file:read and file:write.
        let (denied_read_status, denied_read_body) = send_json(
            &router,
            Method::POST,
            "/api/plugins/files/tags/get",
            Some(json!({
                "pluginId": "app-log",
                "relativePath": "Photos/sunset.png"
            })),
        )
        .await;
        assert_eq!(denied_read_status, StatusCode::FORBIDDEN);
        assert_eq!(denied_read_body["code"], json!("plugin_permission_denied"));

        let (denied_write_status, denied_write_body) = send_json(
            &router,
            Method::POST,
            "/api/plugins/files/tags/set",
            Some(json!({
                "pluginId": "app-log",
                "relativePath": "Photos/sunset.png",
                "tags": ["Blocked"]
            })),
        )
        .await;
        assert_eq!(denied_write_status, StatusCode::FORBIDDEN);
        assert_eq!(denied_write_body["code"], json!("plugin_permission_denied"));

        // Core plugin with file:read + file:write (app-docs) succeeds through plugin routes.
        let (plugin_list_status, plugin_list_body) = send_json(
            &router,
            Method::POST,
            "/api/plugins/files/tags/list",
            Some(json!({
                "pluginId": "app-docs",
                "filter": { "includeUntagged": true }
            })),
        )
        .await;
        assert_eq!(
            plugin_list_status,
            StatusCode::OK,
            "plugin list failed: {plugin_list_body}"
        );
        assert_eq!(
            plugin_list_body["files"].as_array().expect("files").len(),
            2
        );

        // Excluded path must fail closed with path_excluded (no existence oracle).
        let (excl_status, excl_body) = send_json(
            &router,
            Method::POST,
            "/api/files/tags/get",
            Some(json!({ "relativePath": "Private/hidden.png" })),
        )
        .await;
        assert_eq!(excl_status, StatusCode::FORBIDDEN);
        assert_eq!(excl_body["code"], json!("path_excluded"));

        let (excl_missing_status, excl_missing_body) = send_json(
            &router,
            Method::POST,
            "/api/files/tags/get",
            Some(json!({ "relativePath": "Private/does-not-exist.png" })),
        )
        .await;
        assert_eq!(excl_missing_status, StatusCode::FORBIDDEN);
        assert_eq!(excl_missing_body["code"], json!("path_excluded"));
    }

    #[test]
    fn mcp_image_tag_tools_roundtrip_and_reject_unknown_fields_and_excluded_paths() {
        let temp_root = TempVaultGuard::create("mcp-roundtrip");
        let vault_dir = temp_root.path().join("vault");
        let gallery_dir = vault_dir.join("Gallery");
        let hidden_dir = vault_dir.join("Secret");
        fs::create_dir_all(&gallery_dir).expect("create gallery dir");
        fs::create_dir_all(&hidden_dir).expect("create secret dir");
        fs::write(gallery_dir.join("cat.png"), minimal_png_1x1()).expect("write cat");
        fs::write(gallery_dir.join("dog.png"), minimal_png_1x1()).expect("write dog");
        fs::write(hidden_dir.join("private.png"), minimal_png_1x1()).expect("write private");

        let state = create_server_state_with_excluded(temp_root.path(), &vault_dir, "Secret/");

        // set_vault_file_tags via MCP.
        let set_response = call_mcp_tool(
            &state,
            "set_vault_file_tags",
            json!({
                "relativePath": "Gallery/cat.png",
                "tags": ["Pets/Cats/Indoor", "Favorites"]
            }),
        );
        assert_eq!(set_response["result"]["isError"], json!(false));
        assert_eq!(
            set_response["result"]["structuredContent"]["tags"],
            json!(["Favorites", "Pets/Cats/Indoor"])
        );

        // get_vault_file_tags via MCP.
        let get_response = call_mcp_tool(
            &state,
            "get_vault_file_tags",
            json!({ "relativePath": "Gallery/cat.png" }),
        );
        assert_eq!(get_response["result"]["isError"], json!(false));
        assert_eq!(
            get_response["result"]["structuredContent"]["source"],
            json!("sidecar")
        );

        // list_vault_file_tags via MCP with includeUntagged.
        let list_response = call_mcp_tool(
            &state,
            "list_vault_file_tags",
            json!({ "folderPrefix": "Gallery", "includeUntagged": true }),
        );
        assert_eq!(list_response["result"]["isError"], json!(false));
        assert_eq!(
            list_response["result"]["structuredContent"]["files"]
                .as_array()
                .expect("files")
                .len(),
            2
        );

        // Unknown fields must be strictly rejected.
        let bad_args = call_mcp_tool(
            &state,
            "get_vault_file_tags",
            json!({ "relativePath": "Gallery/cat.png", "unexpected": true }),
        );
        assert_eq!(bad_args["result"]["isError"], json!(true));
        assert_eq!(
            bad_args["result"]["structuredContent"]["code"],
            json!("invalid_tool_arguments")
        );

        // Excluded path must fail with path_excluded over MCP.
        let excluded = call_mcp_tool(
            &state,
            "set_vault_file_tags",
            json!({ "relativePath": "Secret/private.png", "tags": ["Leaked"] }),
        );
        assert_eq!(excluded["result"]["isError"], json!(true));
        assert_eq!(
            excluded["result"]["structuredContent"]["code"],
            json!("path_excluded")
        );

        // Video XMP tags roundtrip cleanly over MCP (creating companion .mp4.xmp sidecar).
        fs::write(
            gallery_dir.join("clip.mp4"),
            b"\x00\x00\x00\x14ftypisom\x00\x00\x02\x00isom",
        )
        .expect("write clip.mp4");
        let set_video = call_mcp_tool(
            &state,
            "set_vault_file_tags",
            json!({
                "relativePath": "Gallery/clip.mp4",
                "tags": ["Videos/Demos", "Favorites"]
            }),
        );
        assert_eq!(set_video["result"]["isError"], json!(false));
        assert_eq!(
            set_video["result"]["structuredContent"]["sidecarPath"],
            json!("Gallery/clip.mp4.xmp")
        );
        assert_eq!(
            set_video["result"]["structuredContent"]["tags"],
            json!(["Favorites", "Videos/Demos"])
        );
        let get_video = call_mcp_tool(
            &state,
            "get_vault_file_tags",
            json!({ "relativePath": "Gallery/clip.mp4" }),
        );
        assert_eq!(get_video["result"]["isError"], json!(false));
        assert_eq!(
            get_video["result"]["structuredContent"]["tags"],
            json!(["Favorites", "Videos/Demos"])
        );

        // Non-nullable schema keys must reject explicit JSON null on list_vault_file_tags and get_link_graph.
        for null_payload in [
            json!({ "folderPrefix": null }),
            json!({ "tagPrefix": null }),
            json!({ "includeUntagged": null }),
        ] {
            let null_response = call_mcp_tool(&state, "list_vault_file_tags", null_payload.clone());
            assert_eq!(
                null_response["result"]["isError"],
                json!(true),
                "list_vault_file_tags must reject null payload `{null_payload}`"
            );
            assert_eq!(
                null_response["result"]["structuredContent"]["code"],
                json!("invalid_tool_arguments")
            );
        }

        let null_graph = call_mcp_tool(&state, "get_link_graph", json!({ "includeOrphans": null }));
        assert_eq!(null_graph["result"]["isError"], json!(true));
        assert_eq!(
            null_graph["result"]["structuredContent"]["code"],
            json!("invalid_tool_arguments")
        );
    }
}
