// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! End-to-end integration tests for the `stratomicon-server` `axum` HTTP REST API,
//! security guards, asset/file delivery, and transport parity contract.

#![forbid(unsafe_code)]

#[cfg(test)]
mod tests {
    use std::error::Error;
    use std::fs;
    use std::path::{Path, PathBuf};
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::sync::{Arc, Mutex};
    use std::time::{SystemTime, UNIX_EPOCH};

    use axum::body::Body;
    use axum::http::{header, HeaderMap, Method, Request, StatusCode};
    use axum::Router;
    use http_body_util::BodyExt;
    use serde_json::{json, Value};
    use stratomicon_core::{
        CoreApi, CoreError, RuntimeMode, SettingsBucket, SettingsScope, SettingsValue,
        SettingsWriteOptions, LOCAL_SETTINGS_FILE_NAME,
    };
    use stratomicon_library::constant_time_eq_bytes;
    use stratomicon_server::config::{ServerConfig, TransportMode, MAX_AUTH_TOKEN_BYTES};
    use stratomicon_server::error::ServerError;
    use stratomicon_server::security::{
        extract_bearer_token, is_allowed_loopback_origin, percent_decode_relative_path,
    };
    use stratomicon_server::{build_router, ServerHostMode, ServerState, MAX_HTTP_BODY_BYTES};
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::{TcpListener, TcpStream};
    use tower::ServiceExt;

    static TEST_DIR_SEQUENCE: AtomicU64 = AtomicU64::new(0);

    fn unique_temp_dir(label: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_or(0, |duration| duration.as_nanos());
        let sequence = TEST_DIR_SEQUENCE.fetch_add(1, Ordering::Relaxed);
        std::env::temp_dir().join(format!(
            "stratomicon-server-http-{label}-{}-{nanos}-{sequence}",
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

    async fn send_json(
        router: &Router,
        method: Method,
        uri: &str,
        body: Option<Value>,
        headers: &[(&str, &str)],
    ) -> (StatusCode, Value) {
        let mut builder = Request::builder().method(method).uri(uri);
        for &(name, value) in headers {
            builder = builder.header(name, value);
        }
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

    async fn send_raw(
        router: &Router,
        method: Method,
        uri: &str,
        headers: &[(&str, &str)],
    ) -> (StatusCode, HeaderMap, Vec<u8>) {
        let mut builder = Request::builder().method(method).uri(uri);
        for &(name, value) in headers {
            builder = builder.header(name, value);
        }
        let request = builder.body(Body::empty()).expect("request must build");
        let response = router
            .clone()
            .oneshot(request)
            .await
            .expect("router oneshot must not error");
        let status = response.status();
        let response_headers = response.headers().clone();
        let bytes = response
            .into_body()
            .collect()
            .await
            .expect("body must collect")
            .to_bytes()
            .to_vec();
        (status, response_headers, bytes)
    }

    fn setup_seeded_router(temp_vault: &Path) -> (Router, String) {
        let vault_str = temp_vault.to_str().expect("utf8 path").to_owned();
        let state = ServerState::new(RuntimeMode::LocalVault);
        state
            .configure_core_plugins_dir(&core_plugins_dir())
            .expect("core plugins must load");
        (build_router(state), vault_str)
    }

    #[test]
    fn config_parses_cli_and_env_redacts_secrets_and_enforces_token_bounds() {
        let env_map = |key: &str| match key {
            "STRATOMICON_SERVER_BIND" => Some("127.0.0.1:4173".to_owned()),
            "STRATOMICON_API_TOKEN" => Some("top-secret-token-123".to_owned()),
            "STRATOMICON_VAULT_PATH" => Some("/tmp/my-vault".to_owned()),
            "STRATOMICON_SEED_VAULT" => Some("false".to_owned()),
            _ => None,
        };

        let config = ServerConfig::parse_args_and_env(["stratomicon-server"], env_map)
            .expect("env config must parse");
        assert_eq!(config.bind_address.to_string(), "127.0.0.1:4173");
        assert_eq!(config.auth_token.as_deref(), Some("top-secret-token-123"));
        assert_eq!(config.vault_path, Some(PathBuf::from("/tmp/my-vault")));
        assert!(!config.seed_vault_if_empty);
        assert_eq!(config.transport, TransportMode::Http);

        let debug_output = format!("{config:?}");
        assert!(
            !debug_output.contains("top-secret-token-123"),
            "Debug output must redact auth_token: {debug_output}"
        );
        assert!(debug_output.contains("REDACTED"));

        let stdio_config = ServerConfig::parse_args_and_env(
            [
                "stratomicon-server",
                "--stdio",
                "--vault",
                "/tmp/cli-vault",
                "--bind",
                "127.0.0.1:5000",
            ],
            |_| None,
        )
        .expect("CLI flags must parse");
        assert_eq!(stdio_config.transport, TransportMode::Stdio);
        assert_eq!(
            stdio_config.vault_path,
            Some(PathBuf::from("/tmp/cli-vault"))
        );
        assert_eq!(stdio_config.bind_address.to_string(), "127.0.0.1:5000");

        let token_n_minus_one = "a".repeat(MAX_AUTH_TOKEN_BYTES - 1);
        let token_n = "a".repeat(MAX_AUTH_TOKEN_BYTES);
        let token_n_plus_one = "a".repeat(MAX_AUTH_TOKEN_BYTES + 1);
        assert!(ServerConfig::parse_args_and_env(
            ["stratomicon-server", "--auth-token", &token_n_minus_one],
            |_| None
        )
        .is_ok());
        assert!(ServerConfig::parse_args_and_env(
            ["stratomicon-server", "--auth-token", &token_n],
            |_| None
        )
        .is_ok());
        assert!(ServerConfig::parse_args_and_env(
            ["stratomicon-server", "--auth-token", &token_n_plus_one],
            |_| None
        )
        .is_err());
        assert!(ServerConfig::parse_args_and_env(
            ["stratomicon-server", "--bind", "not-an-addr"],
            |_| None
        )
        .is_err());
    }

    #[test]
    fn security_validators_enforce_loopback_origins_bearer_auth_and_safe_paths() {
        assert!(constant_time_eq_bytes(b"secret", b"secret"));
        assert!(!constant_time_eq_bytes(b"secret", b"secrex"));
        assert!(!constant_time_eq_bytes(b"secret", b"short"));

        assert_eq!(extract_bearer_token("Bearer abc-123"), Some("abc-123"));
        assert_eq!(extract_bearer_token("bearer token"), Some("token"));
        assert_eq!(extract_bearer_token("Basic dXNlcjpwYXNz"), None);
        assert_eq!(extract_bearer_token("Bearer   "), None);

        for allowed in [
            "http://localhost",
            "http://localhost:3847",
            "http://127.0.0.1",
            "http://127.0.0.1:4173",
            "http://[::1]:3847",
            "https://localhost:8443",
            "https://127.0.0.1:8443",
            "https://[::1]",
        ] {
            assert!(
                is_allowed_loopback_origin(allowed),
                "expected allowed loopback origin: {allowed}"
            );
        }

        for rejected in [
            "",
            "null",
            "file://",
            "ftp://127.0.0.1:21",
            "http://evil.example.com",
            "http://localhost.evil.com",
            "http://127.0.0.1.evil.com:3847",
            "http://user:pass@127.0.0.1:3847",
            "http://127.0.0.1:3847/path",
            "http://127.0.0.1:99999",
            "http://127.0.0.1:abc",
            "javascript:alert(1)",
        ] {
            assert!(
                !is_allowed_loopback_origin(rejected),
                "expected rejected origin: {rejected}"
            );
        }

        assert_eq!(
            percent_decode_relative_path("docs/my%20manual.pdf").expect("valid path"),
            "docs/my manual.pdf"
        );
        for unsafe_path in [
            "",
            "../secret.txt",
            "%2e%2e/secret.txt",
            "docs/%2e%2e/secret.txt",
            ".stratomicon/index.sqlite3",
            "docs/bad%00.pdf",
            "docs\\secret.pdf",
            "C:/Windows/win.ini",
            "bad%ZZescape.txt",
        ] {
            assert!(
                percent_decode_relative_path(unsafe_path).is_err(),
                "expected unsafe path rejection: {unsafe_path}"
            );
        }
    }

    #[test]
    fn server_error_maps_status_codes_chains_source_and_sanitizes_messages() {
        let not_found = ServerError::Core(CoreError::EntityNotFound);
        assert_eq!(not_found.code(), "entity_not_found");
        assert_eq!(not_found.status_code(), StatusCode::NOT_FOUND);
        assert!(not_found.source().is_some());

        let conflict = ServerError::Core(CoreError::TargetPathExists);
        assert_eq!(conflict.status_code(), StatusCode::CONFLICT);

        let syntax = ServerError::Core(CoreError::NomBase(stratomicon_core::NomBaseError::new(
            stratomicon_core::NomBaseErrorCode::UnexpectedToken,
            9,
            1,
        )));
        assert_eq!(syntax.status_code(), StatusCode::BAD_REQUEST);
        assert!(syntax.sanitized_message().contains("line 9"));

        let auth = ServerError::AuthRequired;
        assert_eq!(auth.code(), "unauthorized");
        assert_eq!(auth.status_code(), StatusCode::UNAUTHORIZED);
        assert!(auth.source().is_none());

        let external_open = ServerError::ExternalOpenUnsupported;
        assert_eq!(external_open.code(), "external_open_unsupported");
        assert_eq!(external_open.status_code(), StatusCode::NOT_IMPLEMENTED);
    }

    #[tokio::test]
    async fn http_api_executes_runtime_entity_folder_move_and_rebuild_lifecycle() {
        let temp_vault = unique_temp_dir("entity-lifecycle");
        let (router, vault_str) = setup_seeded_router(&temp_vault);

        let (health_status, health_body) =
            send_json(&router, Method::GET, "/health", None, &[]).await;
        assert_eq!(health_status, StatusCode::OK);
        assert_eq!(health_body["status"], json!("ready"));
        assert_eq!(health_body["vaultOpen"], json!(false));

        let (schema_status, schema_body) =
            send_json(&router, Method::GET, "/api/schema", None, &[]).await;
        assert_eq!(schema_status, StatusCode::OK);
        assert!(schema_body["entityRules"]
            .as_array()
            .expect("entityRules")
            .iter()
            .any(|rule| rule["directive"] == json!("document")));

        let (status_code, runtime) =
            send_json(&router, Method::GET, "/api/runtime/status", None, &[]).await;
        assert_eq!(status_code, StatusCode::OK);
        assert_eq!(runtime["applicationName"], json!("Stratomicon"));
        assert_eq!(runtime["vaultPath"], Value::Null);

        let (unopened_status, unopened_err) = send_json(
            &router,
            Method::POST,
            "/api/entities/list",
            Some(json!({ "filter": {} })),
            &[],
        )
        .await;
        assert_eq!(unopened_status, StatusCode::BAD_REQUEST);
        assert_eq!(unopened_err["code"], json!("vault_not_open"));

        let (set_status, set_body) = send_json(
            &router,
            Method::POST,
            "/api/runtime/vault-path",
            Some(json!({ "rawPath": format!("{vault_str}/") })),
            &[],
        )
        .await;
        assert_eq!(set_status, StatusCode::OK);
        assert_eq!(set_body["vaultPath"], json!(vault_str.replace('\\', "/")));

        let (open_status, snapshot) = send_json(
            &router,
            Method::POST,
            "/api/vault/open",
            Some(json!({ "rawPath": vault_str, "seedIfEmpty": true })),
            &[],
        )
        .await;
        assert_eq!(open_status, StatusCode::OK);
        let initial_entity_count = snapshot["stats"]["entityCount"]
            .as_u64()
            .expect("entityCount");
        assert!(initial_entity_count >= 6);

        let (list_status, entities) = send_json(
            &router,
            Method::POST,
            "/api/entities/list",
            Some(json!({ "filter": { "searchQuery": "Welcome" } })),
            &[],
        )
        .await;
        assert_eq!(list_status, StatusCode::OK);
        assert_ne!(
            entities.as_array().expect("entities array"),
            &Vec::<serde_json::Value>::new()
        );

        let (get_status, welcome) =
            send_json(&router, Method::GET, "/api/entities/4wElC0mE1a", None, &[]).await;
        assert_eq!(get_status, StatusCode::OK);
        assert_eq!(welcome["file"]["entity"]["id"], json!("4wElC0mE1a"));

        let (folder_status, folders) = send_json(
            &router,
            Method::POST,
            "/api/folders/create",
            Some(json!({ "relativePath": "inbox/daily" })),
            &[],
        )
        .await;
        assert_eq!(folder_status, StatusCode::OK);
        let (list_folders_status, listed_folders) =
            send_json(&router, Method::GET, "/api/folders", None, &[]).await;
        assert_eq!(list_folders_status, StatusCode::OK);
        assert_eq!(listed_folders, folders);

        verify_entity_crud_cycle(&router, initial_entity_count).await;
        let _ = fs::remove_dir_all(&temp_vault);
    }

    async fn verify_entity_crud_cycle(router: &Router, initial_entity_count: u64) {
        let (invalid_status, invalid_err) = send_json(
            router,
            Method::POST,
            "/api/entities/create",
            Some(json!({
                "request": {
                    "directive": "document",
                    "relativePath": "notes/Missing Spec.nom",
                    "title": "Missing Spec",
                    "fields": [],
                    "blocks": []
                }
            })),
            &[],
        )
        .await;
        assert_eq!(invalid_status, StatusCode::BAD_REQUEST);
        assert_eq!(invalid_err["code"], json!("schema_validation_failed"));

        let (create_status, created) = send_json(
            router,
            Method::POST,
            "/api/entities/create",
            Some(json!({
                "request": {
                    "directive": "document",
                    "relativePath": "notes/HTTP Demo.nom",
                    "title": "HTTP Demo",
                    "fields": [
                        { "name": "doc_spec", "arguments": [{ "kind": "bare", "value": "0.1.0" }] },
                        { "name": "template", "arguments": [{ "kind": "bare", "value": "8tPlT4sK1b" }] }
                    ],
                    "blocks": []
                }
            })),
            &[],
        )
        .await;
        assert_eq!(create_status, StatusCode::OK);
        assert_eq!(created["title"], json!("HTTP Demo"));
        let entity_id = created["file"]["entity"]["id"]
            .as_str()
            .expect("created id")
            .to_owned();
        let created_revision = created["revision"]
            .as_str()
            .expect("created revision")
            .to_owned();

        let mut edited_file = created["file"].clone();
        edited_file["entity"]["blocks"]
            .as_array_mut()
            .expect("blocks")
            .push(json!({
                "id": "b1HtTp",
                "directive": "text",
                "children": [{
                    "kind": "field",
                    "name": "body",
                    "arguments": [{ "kind": "quoted", "value": "Edited **HTTP** note linking [[4wElC0mE1a]]" }]
                }]
            }));
        let (save_status, saved) = send_json(
            router,
            Method::POST,
            "/api/entities/save",
            Some(json!({ "file": edited_file, "expectedRevision": created_revision })),
            &[],
        )
        .await;
        assert_eq!(save_status, StatusCode::OK);
        let saved_raw = saved["rawNom"].as_str().expect("rawNom");
        assert!(saved_raw.contains("Edited **HTTP** note") && !saved_raw.contains("\n    title "));
        assert_ne!(saved["revision"], json!(created_revision));

        verify_entity_move_rebuild_delete(router, &entity_id, initial_entity_count).await;
    }

    async fn verify_entity_move_rebuild_delete(
        router: &Router,
        entity_id: &str,
        initial_entity_count: u64,
    ) {
        let (move_status, moved) = send_json(
            router,
            Method::POST,
            "/api/entities/move",
            Some(json!({ "entityId": entity_id, "newRelativePath": "archive/HTTP Renamed.nom" })),
            &[],
        )
        .await;
        assert_eq!(move_status, StatusCode::OK);
        assert_eq!(moved["relativePath"], json!("archive/HTTP Renamed.nom"));
        assert_eq!(moved["title"], json!("HTTP Renamed"));

        let raw_nom = moved["rawNom"].as_str().expect("rawNom").to_owned();
        let moved_revision = moved["revision"]
            .as_str()
            .expect("moved revision")
            .to_owned();
        let (save_raw_status, raw_saved) = send_json(
            router,
            Method::POST,
            "/api/entities/save-raw",
            Some(json!({
                "entityId": entity_id,
                "rawSource": raw_nom,
                "expectedRevision": moved_revision
            })),
            &[],
        )
        .await;
        assert_eq!(save_raw_status, StatusCode::OK);
        assert_eq!(raw_saved["file"]["entity"]["id"], json!(entity_id));

        let (rebuild_status, rebuilt) = send_json(
            router,
            Method::POST,
            "/api/index/rebuild",
            Some(json!({})),
            &[],
        )
        .await;
        assert_eq!(rebuild_status, StatusCode::OK);
        assert_eq!(rebuilt["entityCount"], json!(initial_entity_count + 1));

        let (delete_status, deleted_stats) = send_json(
            router,
            Method::POST,
            "/api/entities/delete",
            Some(json!({ "entityId": entity_id })),
            &[],
        )
        .await;
        assert_eq!(delete_status, StatusCode::OK);
        assert_eq!(deleted_stats["entityCount"], json!(initial_entity_count));
    }

    #[tokio::test]
    async fn http_api_dispatches_vault_files_runs_pdf_wasm_and_serves_contained_assets() {
        let temp_vault = unique_temp_dir("files-plugins");
        let (router, vault_str) = setup_seeded_router(&temp_vault);
        let (open_status, _) = send_json(
            &router,
            Method::POST,
            "/api/vault/open",
            Some(json!({ "rawPath": vault_str, "seedIfEmpty": true })),
            &[],
        )
        .await;
        assert_eq!(open_status, StatusCode::OK);

        fs::write(
            temp_vault.join("manual.pdf"),
            "%PDF-1.7\n1 0 obj << /Type /Page >> endobj\ntrailer\n%%EOF\n",
        )
        .expect("pdf write");
        fs::write(temp_vault.join("notes.txt"), "Plain text").expect("txt write");
        fs::write(temp_vault.join("blob.bin"), b"\x00\xFF\x02").expect("bin write");

        let (files_status, files) = send_json(&router, Method::GET, "/api/files", None, &[]).await;
        assert_eq!(files_status, StatusCode::OK);
        assert!(files
            .as_array()
            .expect("files")
            .iter()
            .any(|entry| entry["relativePath"] == "manual.pdf"));

        let (open_pdf_status, opened_pdf) = send_json(
            &router,
            Method::POST,
            "/api/files/open",
            Some(json!({ "relativePath": "manual.pdf", "mimeType": "application/pdf" })),
            &[],
        )
        .await;
        assert_eq!(open_pdf_status, StatusCode::OK);
        assert_eq!(opened_pdf["kind"], json!("plugin_handled"));
        assert_eq!(opened_pdf["pluginId"], json!("app-pdf"));

        let (invoke_status, pdf_meta) = send_json(
            &router,
            Method::POST,
            "/api/plugins/invoke",
            Some(json!({
                "pluginId": "app-pdf",
                "command": "inspect_pdf",
                "payload": { "relativePath": "manual.pdf" }
            })),
            &[],
        )
        .await;
        assert_eq!(invoke_status, StatusCode::OK);
        assert_eq!(pdf_meta["isValidPdf"], json!(true));
        assert_eq!(pdf_meta["pdfVersion"], json!("1.7"));

        verify_raw_text_and_binary_routes(&router).await;
        verify_assets_external_open_and_wasm_toggle(&router).await;
        let _ = fs::remove_dir_all(&temp_vault);
    }

    async fn verify_raw_text_and_binary_routes(router: &Router) {
        let (sync_status, sync_rules) = send_json(
            router,
            Method::POST,
            "/api/plugins/sync-rules",
            Some(json!({ "relativePath": "manual.pdf" })),
            &[],
        )
        .await;
        assert_eq!(sync_status, StatusCode::OK);
        assert_eq!(sync_rules["pluginId"], json!("app-pdf"));

        let (open_txt_status, opened_txt) = send_json(
            router,
            Method::POST,
            "/api/files/open",
            Some(json!({ "relativePath": "notes.txt" })),
            &[],
        )
        .await;
        assert_eq!(open_txt_status, StatusCode::OK);
        let notes_revision = opened_txt["revision"]
            .as_str()
            .expect("opened raw_text revision")
            .to_owned();

        let (raw_txt_status, saved_txt) = send_json(
            router,
            Method::POST,
            "/api/files/save-raw-text",
            Some(json!({
                "relativePath": "notes.txt",
                "content": "Updated via HTTP",
                "expectedRevision": notes_revision
            })),
            &[],
        )
        .await;
        assert_eq!(raw_txt_status, StatusCode::OK);
        assert_eq!(saved_txt["content"], json!("Updated via HTTP"));
        assert_ne!(saved_txt["revision"], json!(notes_revision));

        let (b64_status, b64_file) = send_json(
            router,
            Method::POST,
            "/api/files/read-base64",
            Some(json!({ "relativePath": "blob.bin" })),
            &[],
        )
        .await;
        assert_eq!(b64_status, StatusCode::OK);
        assert_eq!(b64_file["bytesBase64"], json!("AP8C"));

        let (raw_file_status, raw_file_headers, raw_file_bytes) =
            send_raw(router, Method::GET, "/api/files/raw/notes.txt", &[]).await;
        assert_eq!(raw_file_status, StatusCode::OK);
        assert_eq!(raw_file_bytes, b"Updated via HTTP");
        assert_eq!(
            raw_file_headers
                .get("x-content-type-options")
                .and_then(|value| value.to_str().ok()),
            Some("nosniff")
        );
    }

    async fn verify_assets_external_open_and_wasm_toggle(router: &Router) {
        let (asset_status, asset_headers, asset_bytes) = send_raw(
            router,
            Method::GET,
            "/api/plugins/app-pdf/assets/ui/app-pdf.js",
            &[],
        )
        .await;
        assert_eq!(asset_status, StatusCode::OK);
        assert!(String::from_utf8_lossy(&asset_bytes).contains("StratomiconPdfViewer"));
        assert_eq!(
            asset_headers
                .get(header::CONTENT_TYPE)
                .and_then(|value| value.to_str().ok()),
            Some("text/javascript; charset=utf-8")
        );

        let (escape_status, _, _) =
            send_raw(router, Method::GET, "/api/files/raw/%2e%2e/Cargo.toml", &[]).await;
        assert_eq!(escape_status, StatusCode::BAD_REQUEST);

        let (asset_escape_status, _, _) = send_raw(
            router,
            Method::GET,
            "/api/plugins/app-pdf/assets/%2e%2e/Cargo.toml",
            &[],
        )
        .await;
        assert_eq!(asset_escape_status, StatusCode::BAD_REQUEST);

        let (ext_invalid_status, ext_invalid_err) = send_json(
            router,
            Method::POST,
            "/api/files/open-externally",
            Some(json!({ "relativePath": "../escape.bin" })),
            &[],
        )
        .await;
        assert_eq!(ext_invalid_status, StatusCode::BAD_REQUEST);
        assert_eq!(
            ext_invalid_err["code"],
            json!("invalid_relative_vault_path")
        );

        let (ext_status, ext_err) = send_json(
            router,
            Method::POST,
            "/api/files/open-externally",
            Some(json!({ "relativePath": "blob.bin" })),
            &[],
        )
        .await;
        assert_eq!(ext_status, StatusCode::NOT_IMPLEMENTED);
        assert_eq!(ext_err["code"], json!("external_open_unsupported"));

        let (wasm_off_status, wasm_off_plugins) = send_json(
            router,
            Method::POST,
            "/api/plugins/wasm-enabled",
            Some(json!({ "enabled": false })),
            &[],
        )
        .await;
        assert_eq!(wasm_off_status, StatusCode::OK);
        assert!(wasm_off_plugins
            .as_array()
            .expect("plugins")
            .iter()
            .any(|entry| entry["id"] == "app-pdf" && entry["wasmEnabled"] == false));
    }

    #[tokio::test]
    async fn http_api_enforces_bearer_auth_cors_and_static_frontend_containment() {
        let frontend_dir = unique_temp_dir("static-frontend");
        fs::create_dir_all(&frontend_dir).expect("frontend dir must create");
        fs::write(
            frontend_dir.join("index.html"),
            "<!doctype html><h1>Ok</h1>",
        )
        .expect("index.html must write");

        let state = ServerState::new(RuntimeMode::LocalVault)
            .with_auth_token(Some("local-dev-secret".to_owned()))
            .with_frontend_dir(Some(frontend_dir.clone()));
        let router = build_router(state);

        let (unauth_status, unauth_body) =
            send_json(&router, Method::GET, "/api/runtime/status", None, &[]).await;
        assert_eq!(unauth_status, StatusCode::UNAUTHORIZED);
        assert_eq!(unauth_body["code"], json!("unauthorized"));

        let (wrong_status, _) = send_json(
            &router,
            Method::GET,
            "/api/runtime/status",
            None,
            &[("authorization", "Bearer wrong-token")],
        )
        .await;
        assert_eq!(wrong_status, StatusCode::UNAUTHORIZED);

        let (ok_status, ok_headers, _) = send_raw(
            &router,
            Method::GET,
            "/api/runtime/status",
            &[
                ("authorization", "Bearer local-dev-secret"),
                ("origin", "http://127.0.0.1:4173"),
            ],
        )
        .await;
        assert_eq!(ok_status, StatusCode::OK);
        assert_eq!(
            ok_headers
                .get(header::ACCESS_CONTROL_ALLOW_ORIGIN)
                .and_then(|value| value.to_str().ok()),
            Some("http://127.0.0.1:4173")
        );

        let (evil_status, _) = send_json(
            &router,
            Method::GET,
            "/api/runtime/status",
            None,
            &[
                ("authorization", "Bearer local-dev-secret"),
                ("origin", "https://attacker.example"),
            ],
        )
        .await;
        assert_eq!(evil_status, StatusCode::FORBIDDEN);

        let (index_status, index_headers, index_bytes) =
            send_raw(&router, Method::GET, "/", &[]).await;
        assert_eq!(index_status, StatusCode::OK);
        assert_eq!(index_bytes, b"<!doctype html><h1>Ok</h1>");
        assert_eq!(
            index_headers
                .get(header::CONTENT_TYPE)
                .and_then(|value| value.to_str().ok()),
            Some("text/html; charset=utf-8")
        );

        let (escape_status, _, _) = send_raw(&router, Method::GET, "/%2e%2e/Cargo.toml", &[]).await;
        assert_eq!(escape_status, StatusCode::BAD_REQUEST);

        let _ = fs::remove_dir_all(&frontend_dir);
    }

    #[tokio::test]
    async fn http_server_serves_api_and_mcp_over_real_loopback_tcp_socket() {
        let state = ServerState::new(RuntimeMode::LocalVault);
        let listener = TcpListener::bind("127.0.0.1:0")
            .await
            .expect("loopback listener must bind");
        let address = listener.local_addr().expect("local addr");
        let router = build_router(state);

        let server_task = tokio::spawn(async move {
            let _ = axum::serve(listener, router).await;
        });

        let mut stream = TcpStream::connect(address)
            .await
            .expect("client must connect to loopback socket");
        stream
            .write_all(
                b"GET /api/runtime/status HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n",
            )
            .await
            .expect("request must write");
        let mut raw_response = Vec::new();
        stream
            .read_to_end(&mut raw_response)
            .await
            .expect("response must read");

        let text = String::from_utf8(raw_response).expect("HTTP response must be UTF-8");
        assert!(
            text.starts_with("HTTP/1.1 200 OK"),
            "expected HTTP 200 over real TCP socket: {text}"
        );
        assert!(
            text.contains("\"applicationName\":\"Stratomicon\""),
            "expected runtime status JSON over TCP: {text}"
        );

        server_task.abort();
    }

    #[tokio::test]
    async fn http_api_manages_unified_settings_plugin_isolation_and_spawn_handle() {
        let temp_vault = unique_temp_dir("settings-http");
        let settings_path = temp_vault.join(LOCAL_SETTINGS_FILE_NAME);
        let state = ServerState::new(RuntimeMode::LocalVault);
        state
            .configure_core_plugins_dir(&core_plugins_dir())
            .expect("core plugins must load");
        let _ = state
            .configure_settings_path(&settings_path)
            .expect("settings path must initialize");
        let router = build_router(state.clone());

        // Legacy config and context-menu routes are removed (zero backwards compatibility).
        for legacy_path in [
            "/api/config",
            "/api/config/set",
            "/api/config/remove",
            "/api/config/save-raw",
            "/api/plugins/config/get",
            "/api/context-menus",
        ] {
            let method = if legacy_path == "/api/config" || legacy_path == "/api/context-menus" {
                Method::GET
            } else {
                Method::POST
            };
            let (legacy_status, _) = send_json(&router, method, legacy_path, None, &[]).await;
            assert_eq!(
                legacy_status,
                StatusCode::NOT_FOUND,
                "legacy route `{legacy_path}` must return 404"
            );
        }

        let (get_status, initial_settings) =
            send_json(&router, Method::GET, "/api/settings", None, &[]).await;
        assert_eq!(get_status, StatusCode::OK);
        assert_eq!(
            initial_settings["effective"]["global"]["server"]["auto_start"],
            json!(false)
        );

        let (set_status, updated_scope) = send_json(
            &router,
            Method::POST,
            "/api/settings/set",
            Some(json!({
                "scope": { "kind": "global", "name": "server" },
                "key": "auto_start",
                "value": true,
                "bucket": "device"
            })),
            &[],
        )
        .await;
        assert_eq!(set_status, StatusCode::OK);
        assert_eq!(updated_scope["effectiveEntries"]["auto_start"], json!(true));

        let (get_key_status, get_key_body) = send_json(
            &router,
            Method::POST,
            "/api/settings/get",
            Some(json!({
                "scope": { "kind": "global", "name": "server" },
                "key": "auto_start",
                "view": "effective"
            })),
            &[],
        )
        .await;
        assert_eq!(get_key_status, StatusCode::OK);
        assert_eq!(get_key_body["value"], json!(true));

        // Core plugin app-pdf can read public global:editor but is denied global:server read/write.
        let (plugin_read_status, plugin_read_val) = send_json(
            &router,
            Method::POST,
            "/api/plugins/settings/get",
            Some(json!({
                "pluginId": "app-pdf",
                "scope": { "kind": "global", "name": "editor" },
                "key": "tab_width"
            })),
            &[],
        )
        .await;
        assert_eq!(plugin_read_status, StatusCode::OK);
        assert_eq!(plugin_read_val["value"], json!(4));

        let (plugin_server_read_status, plugin_server_read_body) = send_json(
            &router,
            Method::POST,
            "/api/plugins/settings/get",
            Some(json!({
                "pluginId": "app-pdf",
                "scope": { "kind": "global", "name": "server" },
                "key": "auto_start"
            })),
            &[],
        )
        .await;
        assert_eq!(plugin_server_read_status, StatusCode::FORBIDDEN);
        assert_eq!(
            plugin_server_read_body["code"],
            json!("config_scope_forbidden")
        );

        let (plugin_set_status, pdf_scope) = send_json(
            &router,
            Method::POST,
            "/api/plugins/settings/set",
            Some(json!({
                "pluginId": "app-pdf",
                "scope": { "kind": "plugin", "name": "app-pdf" },
                "key": "default_zoom",
                "value": 125,
                "bucket": "device"
            })),
            &[],
        )
        .await;
        assert_eq!(plugin_set_status, StatusCode::OK);
        assert_eq!(pdf_scope["effectiveEntries"]["default_zoom"], json!(125));

        let (plugin_batch_status, pdf_batch_scope) = send_json(
            &router,
            Method::POST,
            "/api/plugins/settings/set-batch",
            Some(json!({
                "pluginId": "app-pdf",
                "scope": { "kind": "plugin", "name": "app-pdf" },
                "bucket": "device",
                "entries": [
                    { "key": "sidebar_open", "value": true },
                    { "key": "default_zoom", "remove": true }
                ]
            })),
            &[],
        )
        .await;
        assert_eq!(plugin_batch_status, StatusCode::OK);
        assert_eq!(
            pdf_batch_scope["effectiveEntries"]["sidebar_open"],
            json!(true)
        );
        assert!(pdf_batch_scope["effectiveEntries"]
            .get("default_zoom")
            .is_none());

        let (plugin_remove_status, pdf_removed_scope) = send_json(
            &router,
            Method::POST,
            "/api/plugins/settings/remove",
            Some(json!({
                "pluginId": "app-pdf",
                "scope": { "kind": "plugin", "name": "app-pdf" },
                "key": "sidebar_open",
                "bucket": "device"
            })),
            &[],
        )
        .await;
        assert_eq!(plugin_remove_status, StatusCode::OK);
        assert!(pdf_removed_scope["effectiveEntries"]
            .get("sidebar_open")
            .is_none());

        let (forbidden_status, forbidden_body) = send_json(
            &router,
            Method::POST,
            "/api/plugins/settings/set",
            Some(json!({
                "pluginId": "app-pdf",
                "scope": { "kind": "global", "name": "server" },
                "key": "auto_start",
                "value": false,
                "bucket": "device"
            })),
            &[],
        )
        .await;
        assert_eq!(forbidden_status, StatusCode::FORBIDDEN);
        assert_eq!(forbidden_body["code"], json!("config_scope_forbidden"));

        let handle = stratomicon_server::spawn_http_server(
            "127.0.0.1:0".parse().expect("valid loopback addr"),
            state.clone(),
        )
        .await
        .expect("embedded spawn_http_server must bind");
        assert!(handle.is_running());
        let server_status = state
            .get_server_status()
            .expect("server status must resolve");
        assert_eq!(server_status.state, "running");
        assert_eq!(server_status.mode, "standalone");
        assert_eq!(
            server_status.listen_address.as_deref(),
            Some(handle.local_addr().to_string().as_str())
        );

        handle.stop().await;
        assert_eq!(
            state.get_server_status().expect("status after stop").state,
            "stopped"
        );
        let _ = fs::remove_dir_all(&temp_vault);
    }

    #[tokio::test]
    async fn http_api_manages_core_and_plugin_logs_with_core_read_isolation() {
        let temp_vault = unique_temp_dir("logs-http");
        let router = build_logging_test_router(&temp_vault);

        let (enable_status, _) = send_json(
            &router,
            Method::POST,
            "/api/settings/set",
            Some(json!({
                "scope": { "kind": "global", "name": "logging" },
                "key": "enabled",
                "value": true,
                "bucket": "device"
            })),
            &[],
        )
        .await;
        assert_eq!(enable_status, StatusCode::OK);

        let (host_emit_status, host_emit_body) = send_json(
            &router,
            Method::POST,
            "/api/logs/event",
            Some(json!({
                "level": "info",
                "subsystem": "ui",
                "event": "shell.ready",
                "message": "Shell initialized"
            })),
            &[],
        )
        .await;
        assert_eq!(host_emit_status, StatusCode::OK);
        assert_eq!(host_emit_body["recorded"], json!(true));

        let (allow_ext_status, _) = send_json(
            &router,
            Method::POST,
            "/api/plugins/external-allowed",
            Some(json!({ "allowed": true })),
            &[],
        )
        .await;
        assert_eq!(allow_ext_status, StatusCode::OK);

        let (plugin_emit_status, plugin_emit_body) = send_json(
            &router,
            Method::POST,
            "/api/plugins/logs/emit",
            Some(json!({
                "pluginId": "ext-echo",
                "level": "warn",
                "event": "echo.warn",
                "message": "Authorization: Bearer super-secret-token"
            })),
            &[],
        )
        .await;
        assert_eq!(plugin_emit_status, StatusCode::OK);
        assert_eq!(plugin_emit_body["recorded"], json!(true));

        for path in ["/api/plugins/logs/get", "/api/plugins/logs/clear"] {
            let (denied_status, _) = send_json(
                &router,
                Method::POST,
                path,
                Some(json!({ "pluginId": "ext-echo" })),
                &[],
            )
            .await;
            assert_eq!(denied_status, StatusCode::FORBIDDEN, "denied for {path}");
        }

        let (core_read_status, snapshot) = send_json(
            &router,
            Method::POST,
            "/api/plugins/logs/get",
            Some(json!({ "pluginId": "app-log" })),
            &[],
        )
        .await;
        assert_eq!(core_read_status, StatusCode::OK);
        assert_eq!(snapshot["enabled"], json!(true));
        let lines = snapshot["lines"].as_array().expect("lines array");
        assert!(lines.iter().any(|entry| {
            entry["text"]
                .as_str()
                .is_some_and(|text| text.contains("[PLUGIN:ext-echo] echo.warn"))
        }));
        assert!(lines.iter().all(|entry| {
            entry["text"]
                .as_str()
                .is_none_or(|text| !text.contains("super-secret-token"))
        }));

        let (core_clear_status, cleared) = send_json(
            &router,
            Method::POST,
            "/api/plugins/logs/clear",
            Some(json!({ "pluginId": "app-log" })),
            &[],
        )
        .await;
        assert_eq!(core_clear_status, StatusCode::OK);
        assert_eq!(cleared["totalEntries"], json!(0));

        let _ = fs::remove_dir_all(&temp_vault);
    }

    fn build_logging_test_router(temp_vault: &std::path::Path) -> axum::Router {
        let settings_path = temp_vault.join(LOCAL_SETTINGS_FILE_NAME);
        let external_dir = temp_vault
            .join(".stratomicon")
            .join("plugins")
            .join("ext-echo");
        assert!(fs::create_dir_all(&external_dir).is_ok());
        assert!(fs::write(
            external_dir.join("plugin.nom"),
            "NOM 1.0.0\n\nplugin 1eXtEcHo01 2026-12-06T00:00:00Z {\n    plugin_spec 0.5.0\n    id ext-echo\n    name \"External echo\"\n    version 0.1.0\n    origin external\n}\n",
        )
        .is_ok());

        let state = ServerState::new(RuntimeMode::LocalVault);
        assert!(state
            .configure_core_plugins_dir(&core_plugins_dir())
            .is_ok());
        assert!(state.configure_settings_path(&settings_path).is_ok());
        assert!(state.open_vault(temp_vault.to_str(), true).is_ok());
        build_router(state)
    }

    #[tokio::test]
    async fn http_api_manages_vault_registry_create_open_rename_move_reveal_and_remove() {
        let workspace = unique_temp_dir("vault-registry");
        let settings_path = workspace.join(LOCAL_SETTINGS_FILE_NAME);
        let collections_dir = workspace.join("collections");
        let archive_dir = workspace.join("archive");
        let existing_dir = collections_dir.join("Existing");
        fs::create_dir_all(&existing_dir).expect("existing dir");
        fs::create_dir_all(&archive_dir).expect("archive dir");

        let state = ServerState::new(RuntimeMode::LocalVault);
        state
            .configure_settings_path(&settings_path)
            .expect("settings.json must attach");
        let router = build_router(state);

        let (missing_status, missing_body) = send_json(
            &router,
            Method::POST,
            "/api/vault/open",
            Some(json!({
                "rawPath": collections_dir.join("Missing").to_str().expect("utf8"),
                "mustExist": true,
                "seedIfEmpty": false
            })),
            &[],
        )
        .await;
        assert_eq!(missing_status, StatusCode::NOT_FOUND);
        assert_eq!(missing_body["code"], json!("vault_not_found"));

        let (open_status, _) = send_json(
            &router,
            Method::POST,
            "/api/vault/open",
            Some(json!({
                "rawPath": existing_dir.to_str().expect("utf8"),
                "mustExist": true,
                "seedIfEmpty": false
            })),
            &[],
        )
        .await;
        assert_eq!(open_status, StatusCode::OK);

        let (create_status, created) = send_json(
            &router,
            Method::POST,
            "/api/vaults/create",
            Some(json!({
                "parentPath": collections_dir.to_str().expect("utf8"),
                "vaultName": "Enki",
                "seedIfEmpty": false
            })),
            &[],
        )
        .await;
        assert_eq!(create_status, StatusCode::OK);
        let enki_id = created["vault"]["id"].as_str().expect("id").to_owned();
        assert_eq!(created["vault"]["name"], json!("Enki"));

        let (list_status, listed) = send_json(&router, Method::GET, "/api/vaults", None, &[]).await;
        assert_eq!(list_status, StatusCode::OK);
        assert_eq!(listed["vaults"].as_array().expect("vaults").len(), 2);

        verify_http_vault_rename_move_reveal_remove(&router, &enki_id, &archive_dir).await;
        let _ = fs::remove_dir_all(&workspace);
    }

    async fn verify_http_vault_rename_move_reveal_remove(
        router: &Router,
        vault_id: &str,
        archive_dir: &Path,
    ) {
        let (rename_status, renamed) = send_json(
            router,
            Method::POST,
            "/api/vaults/rename",
            Some(json!({ "vaultId": vault_id, "newName": "EnkiPrime" })),
            &[],
        )
        .await;
        assert_eq!(rename_status, StatusCode::OK);
        assert_eq!(renamed["vault"]["id"], json!(vault_id));
        assert_eq!(renamed["vault"]["name"], json!("EnkiPrime"));

        let (move_status, moved) = send_json(
            router,
            Method::POST,
            "/api/vaults/move",
            Some(json!({
                "vaultId": vault_id,
                "newParentPath": archive_dir.to_str().expect("utf8")
            })),
            &[],
        )
        .await;
        assert_eq!(move_status, StatusCode::OK);
        assert_eq!(moved["vault"]["id"], json!(vault_id));
        assert!(archive_dir.join("EnkiPrime").is_dir());

        let (reveal_status, reveal_body) = send_json(
            router,
            Method::POST,
            "/api/vaults/reveal",
            Some(json!({ "vaultId": vault_id })),
            &[],
        )
        .await;
        assert_eq!(reveal_status, StatusCode::NOT_IMPLEMENTED);
        assert_eq!(reveal_body["code"], json!("external_open_unsupported"));

        let (remove_status, after_remove) = send_json(
            router,
            Method::POST,
            "/api/vaults/remove",
            Some(json!({ "vaultId": vault_id })),
            &[],
        )
        .await;
        assert_eq!(remove_status, StatusCode::OK);
        assert_eq!(after_remove["vaults"].as_array().expect("vaults").len(), 1);
        assert!(archive_dir.join("EnkiPrime").is_dir());
    }

    #[tokio::test]
    async fn http_api_toggles_plugin_enablement_and_external_policy_while_mcp_excludes_mutations() {
        let temp_vault = unique_temp_dir("plugin-toggles");
        let router = build_logging_test_router(&temp_vault);

        // External plugin starts inactive until /api/plugins/external-allowed turns it on.
        let (list_status, initial_plugins) =
            send_json(&router, Method::GET, "/api/plugins", None, &[]).await;
        assert_eq!(list_status, StatusCode::OK);
        let initial_ext = initial_plugins
            .as_array()
            .expect("plugins array")
            .iter()
            .find(|entry| entry["id"] == json!("ext-echo"))
            .expect("ext-echo listed");
        assert_eq!(initial_ext["active"], json!(false));
        assert_eq!(initial_ext["status"], json!("disabled_by_external_policy"));
        assert_eq!(initial_ext["wasmMode"], json!("none"));

        let (allow_status, allowed_plugins) = send_json(
            &router,
            Method::POST,
            "/api/plugins/external-allowed",
            Some(json!({ "allowed": true })),
            &[],
        )
        .await;
        assert_eq!(allow_status, StatusCode::OK);
        let active_ext = allowed_plugins
            .as_array()
            .expect("plugins array")
            .iter()
            .find(|entry| entry["id"] == json!("ext-echo"))
            .expect("ext-echo listed");
        assert_eq!(active_ext["active"], json!(true));
        assert_eq!(active_ext["status"], json!("active"));

        // Core app-pdf disables cleanly and blocks its assets with 403.
        let (disable_status, disabled_pdf) = send_json(
            &router,
            Method::POST,
            "/api/plugins/enabled",
            Some(json!({ "pluginId": "app-pdf", "enabled": false })),
            &[],
        )
        .await;
        assert_eq!(disable_status, StatusCode::OK);
        assert_eq!(disabled_pdf["enabled"], json!(false));
        assert_eq!(disabled_pdf["active"], json!(false));
        assert_eq!(disabled_pdf["status"], json!("disabled"));
        assert_eq!(disabled_pdf["wasmMode"], json!("optional"));

        let (asset_status, _, _) = send_raw(
            &router,
            Method::GET,
            "/api/plugins/app-pdf/assets/ui/app-pdf.js",
            &[],
        )
        .await;
        assert_eq!(asset_status, StatusCode::FORBIDDEN);

        // Required core plugin app-log rejects disablement with 403.
        let (req_status, req_body) = send_json(
            &router,
            Method::POST,
            "/api/plugins/enabled",
            Some(json!({ "pluginId": "app-log", "enabled": false })),
            &[],
        )
        .await;
        assert_eq!(req_status, StatusCode::FORBIDDEN);
        assert_eq!(
            req_body["code"],
            json!("required_plugin_cannot_be_disabled")
        );

        // MCP tools/list must never expose plugin enablement or external-policy toggles.
        let (mcp_status, mcp_tools) = send_json(
            &router,
            Method::POST,
            "/mcp",
            Some(json!({
                "jsonrpc": "2.0",
                "id": 1,
                "method": "tools/list",
                "params": {
                    "_meta": {
                        "io.modelcontextprotocol/protocolVersion": "2026-07-28",
                        "io.modelcontextprotocol/clientCapabilities": {}
                    }
                }
            })),
            &[
                ("accept", "application/json, text/event-stream"),
                ("mcp-protocol-version", "2026-07-28"),
                ("mcp-method", "tools/list"),
            ],
        )
        .await;
        assert_eq!(mcp_status, StatusCode::OK);
        let tool_names: Vec<&str> = mcp_tools["result"]["tools"]
            .as_array()
            .expect("tools array")
            .iter()
            .filter_map(|tool| tool["name"].as_str())
            .collect();
        assert!(!tool_names.contains(&"set_plugin_enabled"));
        assert!(!tool_names.contains(&"set_allow_external_plugins"));
        assert!(!tool_names.contains(&"set_file_handler"));

        let _ = fs::remove_dir_all(&temp_vault);
    }

    #[tokio::test]
    async fn http_file_handlers_endpoints_match_ipc_schema_and_route_external_open() {
        let workspace = unique_temp_dir("http-file-handlers");
        let settings_path = workspace.join(LOCAL_SETTINGS_FILE_NAME);
        let vault_dir = workspace.join("vault");
        let nested_dir = vault_dir.join("notes").join("daily");
        fs::create_dir_all(&nested_dir).expect("nested dir");
        fs::write(nested_dir.join("spec.pdf"), b"%PDF-1.7\n%%EOF").expect("write pdf");
        fs::write(nested_dir.join("archive.bin"), b"\0BIN").expect("write bin");
        let core_plugins_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("..")
            .join("..")
            .join("plugins")
            .join("core");

        let state = ServerState::new(RuntimeMode::LocalVault);
        let _ = state
            .configure_settings_path(&settings_path)
            .expect("settings.json init");
        let _ = state
            .configure_core_plugins_dir(&core_plugins_dir)
            .expect("core plugins");
        let _ = state
            .open_vault(Some(vault_dir.to_str().expect("utf8")), false)
            .expect("open vault");
        let router = build_router(state);

        let (list_status, list_body) =
            send_json(&router, Method::GET, "/api/file-handlers", None, &[]).await;
        assert_eq!(list_status, StatusCode::OK);
        let pdf_entry = list_body
            .as_array()
            .expect("file handlers array")
            .iter()
            .find(|entry| entry["extension"] == json!(".pdf"))
            .expect(".pdf entry");
        assert_eq!(pdf_entry["isBinary"], json!(true));
        assert_eq!(pdf_entry["defaultPluginId"], json!("app-pdf"));
        assert_eq!(pdf_entry["effectiveHandler"], json!("plugin:app-pdf"));
        assert_eq!(
            pdf_entry["availablePlugins"][0]["handlerId"],
            json!("plugin:app-pdf")
        );

        let (bin_status, bin_body) = send_json(
            &router,
            Method::POST,
            "/api/files/open",
            Some(json!({ "relativePath": "notes/daily/archive.bin" })),
            &[],
        )
        .await;
        assert_eq!(bin_status, StatusCode::OK);
        assert_eq!(bin_body["kind"], json!("binary_unsupported"));
        assert_eq!(bin_body["folderPath"], json!("notes/daily"));
        assert_eq!(bin_body["extension"], json!(".bin"));
        assert_eq!(bin_body["isKnownExtension"], json!(true));

        let (set_status, set_body) = send_json(
            &router,
            Method::POST,
            "/api/file-handlers/set",
            Some(json!({ "extension": ".pdf", "handler": "external" })),
            &[],
        )
        .await;
        assert_eq!(set_status, StatusCode::OK);
        let updated_pdf = set_body
            .as_array()
            .expect("updated array")
            .iter()
            .find(|entry| entry["extension"] == json!(".pdf"))
            .expect(".pdf entry");
        assert_eq!(updated_pdf["effectiveHandler"], json!("external"));

        let (open_status, open_body) = send_json(
            &router,
            Method::POST,
            "/api/files/open",
            Some(json!({ "relativePath": "notes/daily/spec.pdf" })),
            &[],
        )
        .await;
        assert_eq!(open_status, StatusCode::OK);
        assert_eq!(open_body["kind"], json!("external_open"));
        assert_eq!(open_body["folderPath"], json!("notes/daily"));
        assert_eq!(open_body["extension"], json!(".pdf"));

        verify_http_file_handler_validation_errors(&router).await;
        let _ = fs::remove_dir_all(&workspace);
    }

    async fn verify_http_file_handler_validation_errors(router: &axum::Router) {
        let (bad_ext_status, bad_ext_body) = send_json(
            router,
            Method::POST,
            "/api/file-handlers/set",
            Some(json!({ "extension": ".nom", "handler": "external" })),
            &[],
        )
        .await;
        assert_eq!(bad_ext_status, StatusCode::BAD_REQUEST);
        assert_eq!(
            bad_ext_body["code"],
            json!("unsupported_file_handler_extension")
        );

        let (bad_handler_status, bad_handler_body) = send_json(
            router,
            Method::POST,
            "/api/file-handlers/set",
            Some(json!({ "extension": ".pdf", "handler": "plugin:missing" })),
            &[],
        )
        .await;
        assert_eq!(bad_handler_status, StatusCode::BAD_REQUEST);
        assert_eq!(
            bad_handler_body["code"],
            json!("invalid_file_handler_selection")
        );
    }

    fn copy_dir_tree(source: &Path, destination: &Path) -> std::io::Result<()> {
        fs::create_dir_all(destination)?;
        for entry_result in fs::read_dir(source)? {
            let entry = entry_result?;
            let from = entry.path();
            let to = destination.join(entry.file_name());
            if from.is_dir() {
                copy_dir_tree(&from, &to)?;
            } else if from.is_file() {
                fs::copy(&from, &to)?;
            }
        }
        Ok(())
    }

    async fn verify_mock_external_config_and_revoke(router: &axum::Router) {
        let (own_cfg_status, own_cfg_body) = send_json(
            router,
            Method::POST,
            "/api/plugins/settings/set",
            Some(json!({
                "bucket": "vault_shared",
                "key": "ping_count",
                "pluginId": "mock-external",
                "scope": { "kind": "plugin", "name": "mock-external" },
                "value": 2
            })),
            &[],
        )
        .await;
        assert_eq!(own_cfg_status, StatusCode::OK);
        assert_eq!(own_cfg_body["effectiveEntries"]["ping_count"], json!(2));

        let (core_cfg_status, core_cfg_body) = send_json(
            router,
            Method::POST,
            "/api/plugins/settings/set",
            Some(json!({
                "bucket": "device",
                "key": "allow_external",
                "pluginId": "mock-external",
                "scope": { "kind": "global", "name": "plugins" },
                "value": false
            })),
            &[],
        )
        .await;
        assert_eq!(core_cfg_status, StatusCode::FORBIDDEN);
        assert_eq!(core_cfg_body["code"], json!("config_scope_forbidden"));

        let (revoke_status, revoke_body) = send_json(
            router,
            Method::POST,
            "/api/plugins/external-allowed",
            Some(json!({ "allowed": false })),
            &[],
        )
        .await;
        assert_eq!(revoke_status, StatusCode::OK);
        let relocked_mock = revoke_body
            .as_array()
            .expect("plugins array")
            .iter()
            .find(|entry| entry["id"] == json!("mock-external"))
            .expect("mock-external after disable");
        assert_eq!(
            relocked_mock["status"],
            json!("disabled_by_external_policy")
        );
        assert_eq!(relocked_mock["active"], json!(false));

        let (reblocked_asset_status, _, _) = send_raw(
            router,
            Method::GET,
            "/api/plugins/mock-external/assets/ui/mock-external.js",
            &[],
        )
        .await;
        assert_eq!(reblocked_asset_status, StatusCode::FORBIDDEN);

        let (teardown_status, teardown_body) = send_json(
            router,
            Method::POST,
            "/api/vault/close",
            Some(json!({})),
            &[],
        )
        .await;
        assert_eq!(teardown_status, StatusCode::OK);
        assert_eq!(teardown_body["externalPluginsPath"], Value::Null);
    }

    #[tokio::test]
    async fn http_api_exposes_external_plugins_path_and_gates_mock_external_plugin() {
        let workspace = unique_temp_dir("mock-external-http");
        let settings_path = workspace.join(LOCAL_SETTINGS_FILE_NAME);
        let vault_dir = workspace.join("vault");
        let mock_source = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("..")
            .join("..")
            .join("plugins")
            .join("examples")
            .join("mock-external");
        copy_dir_tree(
            &mock_source,
            &vault_dir
                .join(".stratomicon")
                .join("plugins")
                .join("mock-external"),
        )
        .expect("copy mock external into vault");

        let state = ServerState::new(RuntimeMode::LocalVault);
        let _ = state
            .configure_settings_path(&settings_path)
            .expect("settings.json init");
        let _ = state
            .configure_core_plugins_dir(&core_plugins_dir())
            .expect("core plugins");
        let router = build_router(state);

        let (closed_status, closed_body) =
            send_json(&router, Method::GET, "/api/runtime/status", None, &[]).await;
        assert_eq!(closed_status, StatusCode::OK);
        assert_eq!(closed_body["externalPluginsPath"], Value::Null);

        let vault_str = vault_dir.to_str().expect("utf8 path");
        let (open_status, open_body) = send_json(
            &router,
            Method::POST,
            "/api/vault/open",
            Some(json!({ "rawPath": vault_str, "seedIfEmpty": false })),
            &[],
        )
        .await;
        assert_eq!(open_status, StatusCode::OK);
        let opened_vault_path = open_body["vaultPath"].as_str().expect("vaultPath string");
        let expected_external_path = format!("{opened_vault_path}/.stratomicon/plugins");

        let (status_code, status_body) =
            send_json(&router, Method::GET, "/api/runtime/status", None, &[]).await;
        assert_eq!(status_code, StatusCode::OK);
        assert_eq!(
            status_body["externalPluginsPath"],
            json!(expected_external_path)
        );

        let (list_code, list_body) =
            send_json(&router, Method::GET, "/api/plugins", None, &[]).await;
        assert_eq!(list_code, StatusCode::OK);
        let locked_mock = list_body
            .as_array()
            .expect("plugins array")
            .iter()
            .find(|entry| entry["id"] == json!("mock-external"))
            .expect("mock-external must appear on startup");
        assert_eq!(locked_mock["origin"], json!("external"));
        assert_eq!(locked_mock["status"], json!("disabled_by_external_policy"));
        assert_eq!(locked_mock["active"], json!(false));

        let (blocked_asset_status, _, _) = send_raw(
            &router,
            Method::GET,
            "/api/plugins/mock-external/assets/ui/mock-external.js",
            &[],
        )
        .await;
        assert_eq!(blocked_asset_status, StatusCode::FORBIDDEN);

        let (allow_status, allow_body) = send_json(
            &router,
            Method::POST,
            "/api/plugins/external-allowed",
            Some(json!({ "allowed": true })),
            &[],
        )
        .await;
        assert_eq!(allow_status, StatusCode::OK);
        let active_mock = allow_body
            .as_array()
            .expect("plugins array")
            .iter()
            .find(|entry| entry["id"] == json!("mock-external"))
            .expect("mock-external after enable");
        assert_eq!(active_mock["status"], json!("active"));
        assert_eq!(active_mock["active"], json!(true));

        let (asset_status, _, asset_bytes) = send_raw(
            &router,
            Method::GET,
            "/api/plugins/mock-external/assets/ui/mock-external.js",
            &[],
        )
        .await;
        assert_eq!(asset_status, StatusCode::OK);
        assert!(String::from_utf8_lossy(&asset_bytes).contains("Mock external plugin is active."));

        verify_mock_external_config_and_revoke(&router).await;

        let _ = fs::remove_dir_all(&workspace);
    }

    #[tokio::test]
    async fn http_move_vault_file_plugin_permissions_and_reveal_endpoints_behave_as_specified() {
        let workspace = unique_temp_dir("move-reveal-http");
        let vault_dir = workspace.join("vault");
        let (router, vault_str) = setup_seeded_router(&vault_dir);

        let (open_status, _) = send_json(
            &router,
            Method::POST,
            "/api/vault/open",
            Some(json!({ "rawPath": vault_str, "seedIfEmpty": true })),
            &[],
        )
        .await;
        assert_eq!(open_status, StatusCode::OK);

        fs::create_dir_all(vault_dir.join("notes")).expect("notes dir");
        fs::create_dir_all(vault_dir.join("archive")).expect("archive dir");
        fs::write(vault_dir.join("notes").join("draft.txt"), "hello").expect("seed txt");

        let (move_nom_status, moved_nom) = send_json(
            &router,
            Method::POST,
            "/api/plugins/files/move",
            Some(json!({
                "pluginId": "app-docs",
                "oldRelativePath": "Welcome to Stratomicon.nom",
                "newRelativePath": "archive/Welcome HTTP.nom"
            })),
            &[],
        )
        .await;
        assert_eq!(move_nom_status, StatusCode::OK);
        assert_eq!(moved_nom["isNom"], json!(true));
        assert_eq!(moved_nom["entityId"], json!("4wElC0mE1a"));
        assert_eq!(
            moved_nom["newRelativePath"],
            json!("archive/Welcome HTTP.nom")
        );

        let (denied_status, denied_body) = send_json(
            &router,
            Method::POST,
            "/api/plugins/files/move",
            Some(json!({
                "pluginId": "app-graph",
                "oldRelativePath": "notes/draft.txt",
                "newRelativePath": "archive/draft.txt"
            })),
            &[],
        )
        .await;
        assert_eq!(denied_status, StatusCode::FORBIDDEN);
        assert_eq!(denied_body["code"], json!("plugin_permission_denied"));

        let (move_txt_status, moved_txt) = send_json(
            &router,
            Method::POST,
            "/api/files/move",
            Some(json!({
                "oldRelativePath": "notes/draft.txt",
                "newRelativePath": "archive/final.txt"
            })),
            &[],
        )
        .await;
        assert_eq!(move_txt_status, StatusCode::OK);
        assert_eq!(moved_txt["isNom"], json!(false));
        assert_eq!(moved_txt["newRelativePath"], json!("archive/final.txt"));

        let (reveal_status, reveal_body) = send_json(
            &router,
            Method::POST,
            "/api/files/reveal",
            Some(json!({ "relativePath": "archive/final.txt" })),
            &[],
        )
        .await;
        assert_eq!(reveal_status, StatusCode::NOT_IMPLEMENTED);
        assert_eq!(reveal_body["code"], json!("external_open_unsupported"));

        let (invalid_reveal_status, invalid_reveal_body) = send_json(
            &router,
            Method::POST,
            "/api/files/reveal",
            Some(json!({ "relativePath": "../escape.txt" })),
            &[],
        )
        .await;
        assert_eq!(invalid_reveal_status, StatusCode::BAD_REQUEST);
        assert_eq!(
            invalid_reveal_body["code"],
            json!("invalid_relative_vault_path")
        );

        let _ = fs::remove_dir_all(&workspace);
    }

    async fn assert_http_rename_folder_error_statuses(router: &Router) {
        let error_cases = [
            (
                "/api/folders/rename",
                json!({ "oldRelativePath": "journal", "newName": "archive" }),
                StatusCode::CONFLICT,
                "folder_already_exists",
            ),
            (
                "/api/folders/rename",
                json!({ "oldRelativePath": "journal", "newName": "README" }),
                StatusCode::CONFLICT,
                "target_path_is_file",
            ),
            (
                "/api/folders/rename",
                json!({ "oldRelativePath": "missing", "newName": "renamed" }),
                StatusCode::NOT_FOUND,
                "folder_not_found",
            ),
            (
                "/api/folders/rename",
                json!({ "oldRelativePath": "journal", "newName": "bad/name" }),
                StatusCode::BAD_REQUEST,
                "invalid_folder_name",
            ),
            (
                "/api/plugins/folders/rename",
                json!({ "pluginId": "app-graph", "oldRelativePath": "journal", "newName": "blocked" }),
                StatusCode::FORBIDDEN,
                "plugin_permission_denied",
            ),
        ];

        for (route, payload, expected_status, expected_code) in error_cases {
            let (status, body) = send_json(router, Method::POST, route, Some(payload), &[]).await;
            assert_eq!(status, expected_status, "status for {expected_code}");
            assert_eq!(body["code"], json!(expected_code));
        }
    }

    #[tokio::test]
    async fn http_rename_folder_endpoints_enforce_permissions_and_collision_statuses() {
        let workspace = unique_temp_dir("rename-folder-http");
        let vault_dir = workspace.join("vault");
        let (router, vault_str) = setup_seeded_router(&vault_dir);

        let (open_status, _) = send_json(
            &router,
            Method::POST,
            "/api/vault/open",
            Some(json!({ "rawPath": vault_str, "seedIfEmpty": true })),
            &[],
        )
        .await;
        assert_eq!(open_status, StatusCode::OK);

        fs::create_dir_all(vault_dir.join("notes")).expect("notes dir");
        fs::create_dir_all(vault_dir.join("archive")).expect("archive dir");
        fs::write(vault_dir.join("README"), "root readme").expect("seed README");

        let (plugin_ok_status, renamed_projects) = send_json(
            &router,
            Method::POST,
            "/api/plugins/folders/rename",
            Some(json!({
                "pluginId": "app-docs",
                "oldRelativePath": "projects",
                "newName": "initiatives"
            })),
            &[],
        )
        .await;
        assert_eq!(plugin_ok_status, StatusCode::OK);
        assert_eq!(renamed_projects["oldRelativePath"], json!("projects"));
        assert_eq!(renamed_projects["newRelativePath"], json!("initiatives"));
        assert_eq!(renamed_projects["movedEntityCount"], json!(1));
        assert!(renamed_projects["folders"]
            .as_array()
            .expect("folders array")
            .contains(&json!("initiatives")));

        let (host_ok_status, renamed_notes) = send_json(
            &router,
            Method::POST,
            "/api/folders/rename",
            Some(json!({
                "oldRelativePath": "notes",
                "newName": "journal"
            })),
            &[],
        )
        .await;
        assert_eq!(host_ok_status, StatusCode::OK);
        assert_eq!(renamed_notes["newRelativePath"], json!("journal"));

        assert_http_rename_folder_error_statuses(&router).await;

        let _ = fs::remove_dir_all(&workspace);
    }

    #[tokio::test]
    async fn http_raw_nom_endpoints_validate_save_faulty_open_and_recover() {
        let workspace = unique_temp_dir("invalid-nom-http");
        let vault_dir = workspace.join("vault");
        let (router, vault_str) = setup_seeded_router(&vault_dir);

        let (open_status, snapshot) = send_json(
            &router,
            Method::POST,
            "/api/vault/open",
            Some(json!({ "rawPath": vault_str, "seedIfEmpty": true })),
            &[],
        )
        .await;
        assert_eq!(open_status, StatusCode::OK);
        let first_entity = &snapshot["entities"][0];
        let relative_path = first_entity["relativePath"].as_str().expect("relativePath");
        let entity_id = first_entity["id"].as_str().expect("entity id");
        let (get_status, original) = send_json(
            &router,
            Method::GET,
            &format!("/api/entities/{entity_id}"),
            None,
            &[],
        )
        .await;
        assert_eq!(get_status, StatusCode::OK);
        let original_raw = original["rawNom"].as_str().expect("original rawNom");
        let original_revision = original["revision"]
            .as_str()
            .expect("original revision")
            .to_owned();

        let broken_raw =
            "NOM 1.0.0\n\ndocument 4bRoKeN001 2026-12-06T00:00:00Z {\n    text b1 2026-12-06T00:00:00Z {\n        body \"ok\"\n    }\n}\n  broken_tail\n";
        let (validate_status, validation) = send_json(
            &router,
            Method::POST,
            "/api/entities/validate-raw",
            Some(json!({
                "relativePath": relative_path,
                "rawSource": broken_raw
            })),
            &[],
        )
        .await;
        assert_eq!(validate_status, StatusCode::OK);
        assert_eq!(validation["valid"], json!(false));
        assert_eq!(validation["diagnostic"]["startLine"], json!(8));

        let (save_invalid_status, saved_invalid) = send_json(
            &router,
            Method::POST,
            "/api/entities/save-raw-file",
            Some(json!({
                "relativePath": relative_path,
                "rawSource": broken_raw,
                "expectedRevision": original_revision
            })),
            &[],
        )
        .await;
        assert_eq!(save_invalid_status, StatusCode::OK);
        assert_eq!(saved_invalid["status"], json!("invalid"));
        assert_eq!(saved_invalid["relativePath"], json!(relative_path));
        assert_eq!(saved_invalid["diagnostic"]["startLine"], json!(8));
        let invalid_revision = saved_invalid["revision"]
            .as_str()
            .expect("invalid save revision")
            .to_owned();

        let (open_file_status, reopened) = send_json(
            &router,
            Method::POST,
            "/api/files/open",
            Some(json!({ "relativePath": relative_path })),
            &[],
        )
        .await;
        assert_eq!(open_file_status, StatusCode::OK);
        assert_eq!(reopened["kind"], json!("invalid_nom"));
        assert_eq!(reopened["rawNom"], json!(broken_raw));
        assert_eq!(reopened["revision"], json!(invalid_revision));
        assert_eq!(reopened["diagnostic"]["startLine"], json!(8));

        let (save_valid_status, recovered) = send_json(
            &router,
            Method::POST,
            "/api/entities/save-raw-file",
            Some(json!({
                "relativePath": relative_path,
                "rawSource": original_raw,
                "expectedRevision": invalid_revision
            })),
            &[],
        )
        .await;
        assert_eq!(save_valid_status, StatusCode::OK);
        assert_eq!(recovered["status"], json!("valid"));
        assert_eq!(
            recovered["detail"]["file"]["entity"]["id"],
            json!(entity_id)
        );

        let (revalidate_status, revalidated) = send_json(
            &router,
            Method::POST,
            "/api/entities/validate-raw",
            Some(json!({
                "relativePath": relative_path,
                "rawSource": original_raw
            })),
            &[],
        )
        .await;
        assert_eq!(revalidate_status, StatusCode::OK);
        assert_eq!(revalidated["valid"], json!(true));
        assert!(revalidated["diagnostic"].is_null());

        let _ = fs::remove_dir_all(&workspace);
    }

    #[tokio::test]
    async fn http_api_supports_etag_304_caching_and_rejects_encoded_slashes_in_single_segments() {
        let frontend_dir = unique_temp_dir("etag-caching");
        fs::create_dir_all(&frontend_dir).expect("frontend dir");
        fs::write(frontend_dir.join("index.html"), "<!doctype html><p>v1</p>").expect("index");

        let state =
            ServerState::new(RuntimeMode::LocalVault).with_frontend_dir(Some(frontend_dir.clone()));
        state
            .configure_core_plugins_dir(&core_plugins_dir())
            .expect("core plugins");
        let router = build_router(state);

        let (index_status, index_headers, index_bytes) =
            send_raw(&router, Method::GET, "/", &[]).await;
        assert_eq!(index_status, StatusCode::OK);
        assert_eq!(index_bytes, b"<!doctype html><p>v1</p>");
        assert_eq!(
            index_headers
                .get(header::CACHE_CONTROL)
                .and_then(|value| value.to_str().ok()),
            Some("no-cache")
        );
        let index_etag = index_headers
            .get(header::ETAG)
            .and_then(|value| value.to_str().ok())
            .expect("static index must include ETag")
            .to_owned();

        let (cached_status, cached_headers, cached_bytes) = send_raw(
            &router,
            Method::GET,
            "/",
            &[("if-none-match", index_etag.as_str())],
        )
        .await;
        assert_eq!(cached_status, StatusCode::NOT_MODIFIED);
        assert_eq!(cached_bytes, b"");
        assert_eq!(
            cached_headers
                .get(header::ETAG)
                .and_then(|value| value.to_str().ok()),
            Some(index_etag.as_str())
        );

        assert!(
            index_etag.starts_with("W/\""),
            "static frontend route must emit metadata-derived weak ETag, got `{index_etag}`"
        );
        let strong_equivalent = index_etag
            .strip_prefix("W/")
            .expect("weak ETag carries W/ prefix");
        let (weak_status, _, weak_bytes) = send_raw(
            &router,
            Method::GET,
            "/",
            &[("if-none-match", strong_equivalent)],
        )
        .await;
        assert_eq!(weak_status, StatusCode::NOT_MODIFIED);
        assert_eq!(weak_bytes, b"");

        let (plugin_status, plugin_headers, _) = send_raw(
            &router,
            Method::GET,
            "/api/plugins/app-pdf/assets/ui/app-pdf.js",
            &[],
        )
        .await;
        assert_eq!(plugin_status, StatusCode::OK);
        let plugin_etag = plugin_headers
            .get(header::ETAG)
            .and_then(|value| value.to_str().ok())
            .expect("plugin asset must include ETag")
            .to_owned();
        let (plugin_cached_status, _, plugin_cached_bytes) = send_raw(
            &router,
            Method::GET,
            "/api/plugins/app-pdf/assets/ui/app-pdf.js",
            &[("if-none-match", plugin_etag.as_str())],
        )
        .await;
        assert_eq!(plugin_cached_status, StatusCode::NOT_MODIFIED);
        assert_eq!(plugin_cached_bytes, b"");

        let (entity_slash_status, entity_slash_body) =
            send_json(&router, Method::GET, "/api/entities/abc%2Fdef", None, &[]).await;
        assert_eq!(entity_slash_status, StatusCode::BAD_REQUEST);
        assert_eq!(entity_slash_body["code"], json!("invalid_path_segment"));

        let (plugin_slash_status, _, _) = send_raw(
            &router,
            Method::GET,
            "/api/plugins/app-pdf%2Fevil/assets/ui/app-pdf.js",
            &[],
        )
        .await;
        assert_eq!(plugin_slash_status, StatusCode::BAD_REQUEST);

        let _ = fs::remove_dir_all(&frontend_dir);
    }

    #[tokio::test]
    async fn http_api_supports_raw_vault_file_range_206_416_zero_read_304_and_trim_memory() {
        let vault_dir = unique_temp_dir("range-and-trim");
        fs::create_dir_all(&vault_dir).expect("vault dir");
        fs::write(vault_dir.join("manual.pdf"), b"%PDF-1.7\n0123456789ABCDEF").expect("write pdf");

        let state = ServerState::new(RuntimeMode::LocalVault);
        state
            .configure_core_plugins_dir(&core_plugins_dir())
            .expect("core plugins");
        let _ = state
            .open_vault(Some(vault_dir.to_str().expect("utf8 path")), false)
            .expect("open vault");
        let router = build_router(state);

        let (full_status, full_headers, full_bytes) =
            send_raw(&router, Method::GET, "/api/files/raw/manual.pdf", &[]).await;
        assert_eq!(full_status, StatusCode::OK);
        assert_eq!(full_bytes, b"%PDF-1.7\n0123456789ABCDEF");
        assert_eq!(
            full_headers
                .get(header::ACCEPT_RANGES)
                .and_then(|value| value.to_str().ok()),
            Some("bytes")
        );
        let file_etag = full_headers
            .get(header::ETAG)
            .and_then(|value| value.to_str().ok())
            .expect("raw vault file must include ETag")
            .to_owned();

        let (cached_status, _, cached_bytes) = send_raw(
            &router,
            Method::GET,
            "/api/files/raw/manual.pdf",
            &[
                ("if-none-match", file_etag.as_str()),
                ("range", "bytes=0-3"),
            ],
        )
        .await;
        assert_eq!(cached_status, StatusCode::NOT_MODIFIED);
        assert_eq!(cached_bytes, b"");

        let (partial_status, partial_headers, partial_bytes) = send_raw(
            &router,
            Method::GET,
            "/api/files/raw/manual.pdf",
            &[("range", "bytes=0-7")],
        )
        .await;
        assert_eq!(partial_status, StatusCode::PARTIAL_CONTENT);
        assert_eq!(partial_bytes, b"%PDF-1.7");
        assert_eq!(
            partial_headers
                .get(header::CONTENT_RANGE)
                .and_then(|value| value.to_str().ok()),
            Some("bytes 0-7/25")
        );

        let (unsatisfiable_status, unsatisfiable_headers, unsatisfiable_bytes) = send_raw(
            &router,
            Method::GET,
            "/api/files/raw/manual.pdf",
            &[("range", "bytes=999-1000")],
        )
        .await;
        assert_eq!(unsatisfiable_status, StatusCode::RANGE_NOT_SATISFIABLE);
        assert_eq!(unsatisfiable_bytes, b"");
        assert_eq!(
            unsatisfiable_headers
                .get(header::CONTENT_RANGE)
                .and_then(|value| value.to_str().ok()),
            Some("bytes */25")
        );

        let (invoke_status, _) = send_json(
            &router,
            Method::POST,
            "/api/plugins/invoke",
            Some(json!({
                "pluginId": "app-pdf",
                "command": "inspect_pdf",
                "payload": { "relativePath": "manual.pdf" }
            })),
            &[],
        )
        .await;
        assert_eq!(invoke_status, StatusCode::OK);

        let (trim_status, trim_body) = send_json(
            &router,
            Method::POST,
            "/api/runtime/trim-memory",
            Some(json!({})),
            &[],
        )
        .await;
        assert_eq!(trim_status, StatusCode::OK);
        assert_eq!(trim_body["clearedWasmModules"], json!(1));
        assert_eq!(trim_body["trimmedIndex"], json!(true));

        let _ = fs::remove_dir_all(&vault_dir);
    }

    async fn assert_workspace_state_disabled_and_excluded_from_mcp(router: &axum::Router) {
        let (toggle_status, _) = send_json(
            router,
            Method::POST,
            "/api/settings/set",
            Some(json!({
                "scope": { "kind": "global", "name": "app" },
                "key": "restore_workspace_state",
                "value": false,
                "bucket": "device"
            })),
            &[],
        )
        .await;
        assert_eq!(toggle_status, StatusCode::OK);

        let (reload_status, reload_snapshot) =
            send_json(router, Method::GET, "/api/workspace-state", None, &[]).await;
        assert_eq!(reload_status, StatusCode::OK);
        assert_eq!(reload_snapshot["enabled"], json!(false));
        assert!(reload_snapshot["shell"].is_null());

        let (mcp_status, mcp_tools) = send_json(
            router,
            Method::POST,
            "/mcp",
            Some(json!({
                "jsonrpc": "2.0",
                "id": 1,
                "method": "tools/list",
                "params": {
                    "_meta": {
                        "io.modelcontextprotocol/protocolVersion": "2026-07-28",
                        "io.modelcontextprotocol/clientCapabilities": {}
                    }
                }
            })),
            &[
                ("accept", "application/json, text/event-stream"),
                ("mcp-protocol-version", "2026-07-28"),
                ("mcp-method", "tools/list"),
            ],
        )
        .await;
        assert_eq!(mcp_status, StatusCode::OK);
        assert!(
            !mcp_tools.to_string().contains("workspace_state"),
            "MCP must exclude UI-only workspace state tools"
        );
    }

    #[tokio::test]
    async fn http_api_manages_workspace_state_and_excludes_it_from_mcp() {
        let workspace = unique_temp_dir("workspace-state-http");
        let settings_path = workspace.join(LOCAL_SETTINGS_FILE_NAME);
        let vault_a = workspace.join("VaultA");
        fs::create_dir_all(&vault_a).expect("vault dir");

        let state = ServerState::new(RuntimeMode::LocalVault);
        state
            .configure_core_plugins_dir(&core_plugins_dir())
            .expect("core plugins");
        let _ = state
            .configure_settings_path(&settings_path)
            .expect("settings path");
        let _ = state
            .open_vault(Some(vault_a.to_str().expect("utf8")), false)
            .expect("open vault");
        let router = build_router(state);

        let (initial_status, initial_snapshot) =
            send_json(&router, Method::GET, "/api/workspace-state", None, &[]).await;
        assert_eq!(initial_status, StatusCode::OK);
        assert_eq!(initial_snapshot["enabled"], json!(true));
        assert!(initial_snapshot["shell"].is_null());
        let vault_epoch = initial_snapshot["vaultEpoch"].as_u64().expect("epoch");

        let (batch_status, batch_body) = send_json(
            &router,
            Method::POST,
            "/api/workspace-state/batch",
            Some(json!({
                "expectedVaultEpoch": vault_epoch,
                "shell": { "version": 1, "data": { "activeViewportId": "nom-workspace" } },
                "plugins": {
                    "app-docs": { "version": 1, "data": { "split": true } }
                }
            })),
            &[],
        )
        .await;
        assert_eq!(batch_status, StatusCode::OK);
        assert_eq!(batch_body["saved"], json!(true));

        let (plugin_get_status, plugin_entry) = send_json(
            &router,
            Method::POST,
            "/api/plugins/workspace-state/get",
            Some(json!({ "pluginId": "app-docs" })),
            &[],
        )
        .await;
        assert_eq!(plugin_get_status, StatusCode::OK);
        assert_eq!(plugin_entry["data"]["split"], json!(true));

        let (stale_status, stale_err) = send_json(
            &router,
            Method::POST,
            "/api/workspace-state/shell",
            Some(json!({
                "version": 1,
                "data": { "activeViewportId": "nom-workspace" },
                "expectedVaultEpoch": vault_epoch + 99
            })),
            &[],
        )
        .await;
        assert_eq!(stale_status, StatusCode::CONFLICT);
        assert_eq!(stale_err["code"], json!("stale_vault_epoch"));

        let (inactive_status, _) = send_json(
            &router,
            Method::POST,
            "/api/plugins/workspace-state/save",
            Some(json!({
                "pluginId": "nonexistent-plugin",
                "version": 1,
                "data": {},
                "expectedVaultEpoch": vault_epoch
            })),
            &[],
        )
        .await;
        assert!(
            inactive_status == StatusCode::FORBIDDEN || inactive_status == StatusCode::NOT_FOUND
        );

        assert_workspace_state_disabled_and_excluded_from_mcp(&router).await;
        let _ = fs::remove_dir_all(&workspace);
    }

    #[tokio::test]
    async fn http_api_embedded_mode_blocks_remote_vault_switch_settings_mutations() {
        let shared_core = Arc::new(Mutex::new(CoreApi::new(RuntimeMode::LocalVault)));
        let state = ServerState::from_shared_core_with_mode(
            Arc::clone(&shared_core),
            ServerHostMode::Embedded,
        );
        let router = build_router(state);

        let blocked_requests = [
            (
                "/api/settings/set",
                json!({
                    "scope": { "kind": "global", "name": "server" },
                    "key": "allow_remote_vault_switch",
                    "value": true,
                    "bucket": "device"
                }),
            ),
            (
                "/api/settings/set-batch",
                json!({
                    "scope": { "kind": "global", "name": "server" },
                    "bucket": "device",
                    "entries": [
                        { "key": "auto_start", "value": true },
                        { "key": "allow_remote_vault_switch", "value": true }
                    ]
                }),
            ),
            (
                "/api/settings/remove",
                json!({
                    "scope": { "kind": "global", "name": "server" },
                    "key": "allow_remote_vault_switch",
                    "bucket": "device"
                }),
            ),
            (
                "/api/settings/reset-scope",
                json!({
                    "scope": { "kind": "global", "name": "server" },
                    "bucket": "device"
                }),
            ),
            (
                "/api/plugins/settings/set",
                json!({
                    "pluginId": "app-docs",
                    "scope": { "kind": "global", "name": "server" },
                    "key": "allow_remote_vault_switch",
                    "value": true,
                    "bucket": "device"
                }),
            ),
            (
                "/api/plugins/settings/set-batch",
                json!({
                    "pluginId": "app-docs",
                    "scope": { "kind": "global", "name": "server" },
                    "bucket": "device",
                    "entries": [{ "key": "allow_remote_vault_switch", "value": true }]
                }),
            ),
            (
                "/api/plugins/settings/remove",
                json!({
                    "pluginId": "app-docs",
                    "scope": { "kind": "global", "name": "server" },
                    "key": "allow_remote_vault_switch",
                    "bucket": "device"
                }),
            ),
        ];

        for (path, payload) in blocked_requests {
            let (status, body) = send_json(&router, Method::POST, path, Some(payload), &[]).await;
            assert_eq!(status, StatusCode::CONFLICT, "expected 409 for {path}");
            assert_eq!(
                body["code"],
                json!("vault_switch_locked_by_app"),
                "expected lock code for {path}"
            );
        }

        // Unrelated global:editor write succeeds in embedded mode.
        let (ok_status, ok_body) = send_json(
            &router,
            Method::POST,
            "/api/settings/set",
            Some(json!({
                "scope": { "kind": "global", "name": "editor" },
                "key": "tab_width",
                "value": 2,
                "bucket": "device"
            })),
            &[],
        )
        .await;
        assert_eq!(ok_status, StatusCode::OK);
        assert_eq!(ok_body["effectiveEntries"]["tab_width"], json!(2));

        // Direct desktop CoreApi opt-in remains allowed while embedded HTTP stays locked.
        {
            let mut core = shared_core.lock().expect("core lock");
            let _ = core
                .settings_set(
                    &SettingsScope::global("server").expect("server scope"),
                    "allow_remote_vault_switch",
                    SettingsValue::Bool(true),
                    SettingsWriteOptions::new(SettingsBucket::Device),
                )
                .expect("desktop opt-in");
        }
        let (still_blocked_status, still_blocked_body) = send_json(
            &router,
            Method::POST,
            "/api/settings/remove",
            Some(json!({
                "scope": { "kind": "global", "name": "server" },
                "key": "allow_remote_vault_switch",
                "bucket": "device"
            })),
            &[],
        )
        .await;
        assert_eq!(still_blocked_status, StatusCode::CONFLICT);
        assert_eq!(
            still_blocked_body["code"],
            json!("vault_switch_locked_by_app")
        );
    }

    #[tokio::test]
    async fn http_api_returns_json_413_payload_too_large_and_accepts_explicit_null_optional_fields()
    {
        let vault_dir = unique_temp_dir("413-and-null-parity");
        fs::create_dir_all(&vault_dir).expect("vault dir");
        let (router, vault_str) = setup_seeded_router(&vault_dir);
        let (open_status, _) = send_json(
            &router,
            Method::POST,
            "/api/vault/open",
            Some(json!({ "rawPath": vault_str, "seedIfEmpty": true })),
            &[],
        )
        .await;
        assert_eq!(open_status, StatusCode::OK);

        // Oversized POST /api/* body (> MAX_HTTP_BODY_BYTES) must return JSON 413 envelope.
        let oversized_body = vec![b'a'; MAX_HTTP_BODY_BYTES + 1];
        let request = Request::builder()
            .method(Method::POST)
            .uri("/api/entities/validate-raw")
            .header(header::CONTENT_TYPE, "application/json")
            .body(Body::from(oversized_body))
            .expect("oversized request");
        let response = router
            .clone()
            .oneshot(request)
            .await
            .expect("router oneshot");
        assert_eq!(response.status(), StatusCode::PAYLOAD_TOO_LARGE);
        let bytes = response
            .into_body()
            .collect()
            .await
            .expect("collect body")
            .to_bytes();
        let envelope: Value = serde_json::from_slice(&bytes)
            .expect("413 response on /api/* must be a valid JSON error envelope");
        assert_eq!(envelope["code"], json!("payload_too_large"));

        // Explicit null for filter on POST /api/entities/list matches Tauri IPC parity.
        let (list_null_status, list_null_body) = send_json(
            &router,
            Method::POST,
            "/api/entities/list",
            Some(json!({ "filter": null })),
            &[],
        )
        .await;
        assert_eq!(list_null_status, StatusCode::OK);
        assert!(list_null_body.is_array());

        // Explicit null for fields on POST /api/logs/event and /api/plugins/logs/emit matches IPC.
        let (log_null_status, _) = send_json(
            &router,
            Method::POST,
            "/api/logs/event",
            Some(json!({
                "level": "info",
                "subsystem": "ui",
                "event": "null_fields_test",
                "fields": null,
                "message": null
            })),
            &[],
        )
        .await;
        assert_eq!(log_null_status, StatusCode::OK);

        let (plugin_log_null_status, _) = send_json(
            &router,
            Method::POST,
            "/api/plugins/logs/emit",
            Some(json!({
                "pluginId": "app-docs",
                "level": "info",
                "event": "plugin_null_fields_test",
                "fields": null,
                "message": null
            })),
            &[],
        )
        .await;
        assert_eq!(plugin_log_null_status, StatusCode::OK);

        let _ = fs::remove_dir_all(&vault_dir);
    }

    #[tokio::test]
    async fn http_api_supports_plugin_asset_range_206_416_304_and_accept_ranges() {
        let state = ServerState::new(RuntimeMode::LocalVault);
        state
            .configure_core_plugins_dir(&core_plugins_dir())
            .expect("core plugins");
        let router = build_router(state);

        let asset_uri = "/api/plugins/app-pdf/assets/ui/app-pdf.js";
        let (full_status, full_headers, full_bytes) =
            send_raw(&router, Method::GET, asset_uri, &[]).await;
        assert_eq!(full_status, StatusCode::OK);
        assert!(full_bytes.len() > 32);
        assert_eq!(
            full_headers
                .get(header::ACCEPT_RANGES)
                .and_then(|value| value.to_str().ok()),
            Some("bytes")
        );
        let etag = full_headers
            .get(header::ETAG)
            .and_then(|value| value.to_str().ok())
            .expect("plugin asset ETag")
            .to_owned();

        let (partial_status, partial_headers, partial_bytes) =
            send_raw(&router, Method::GET, asset_uri, &[("range", "bytes=0-15")]).await;
        assert_eq!(partial_status, StatusCode::PARTIAL_CONTENT);
        assert_eq!(partial_bytes, &full_bytes[..16]);
        assert_eq!(
            partial_headers
                .get(header::ACCEPT_RANGES)
                .and_then(|value| value.to_str().ok()),
            Some("bytes")
        );
        assert_eq!(
            partial_headers
                .get(header::CONTENT_RANGE)
                .and_then(|value| value.to_str().ok()),
            Some(format!("bytes 0-15/{}", full_bytes.len()).as_str())
        );

        let (unsatisfiable_status, unsatisfiable_headers, unsatisfiable_bytes) = send_raw(
            &router,
            Method::GET,
            asset_uri,
            &[("range", "bytes=99999999-999999999")],
        )
        .await;
        assert_eq!(unsatisfiable_status, StatusCode::RANGE_NOT_SATISFIABLE);
        assert_eq!(unsatisfiable_bytes, b"");
        assert_eq!(
            unsatisfiable_headers
                .get(header::CONTENT_RANGE)
                .and_then(|value| value.to_str().ok()),
            Some(format!("bytes */{}", full_bytes.len()).as_str())
        );

        let (cached_status, _, cached_bytes) = send_raw(
            &router,
            Method::GET,
            asset_uri,
            &[("if-none-match", etag.as_str()), ("range", "bytes=0-15")],
        )
        .await;
        assert_eq!(cached_status, StatusCode::NOT_MODIFIED);
        assert_eq!(cached_bytes, b"");
    }

    #[tokio::test]
    async fn http_api_rejects_duplicate_authorization_headers() {
        let token = "valid-bearer-token-123";
        let state =
            ServerState::new(RuntimeMode::LocalVault).with_auth_token(Some(token.to_owned()));
        let router = build_router(state);

        let request = Request::builder()
            .method(Method::GET)
            .uri("/api/runtime/status")
            .header(header::AUTHORIZATION, format!("Bearer {token}"))
            .header(header::AUTHORIZATION, "Bearer second-token")
            .body(Body::empty())
            .expect("duplicate auth request");
        let response = router
            .clone()
            .oneshot(request)
            .await
            .expect("router oneshot");
        assert_eq!(response.status(), StatusCode::UNAUTHORIZED);
        assert_eq!(
            response
                .headers()
                .get(header::WWW_AUTHENTICATE)
                .and_then(|value| value.to_str().ok()),
            Some("Bearer")
        );
        let bytes = response
            .into_body()
            .collect()
            .await
            .expect("collect body")
            .to_bytes();
        let envelope: Value = serde_json::from_slice(&bytes).expect("JSON error envelope");
        assert_eq!(envelope["code"], json!("unauthorized"));
    }

    #[tokio::test]
    async fn http_api_enforces_occ_and_returns_structured_409_conflict_envelope() {
        let vault_dir = unique_temp_dir("http-occ-409");
        let (router, vault_str) = setup_seeded_router(&vault_dir);

        let (open_status, _) = send_json(
            &router,
            Method::POST,
            "/api/vault/open",
            Some(json!({ "rawPath": vault_str, "seedIfEmpty": true })),
            &[],
        )
        .await;
        assert_eq!(open_status, StatusCode::OK);

        let (get_status, entity) =
            send_json(&router, Method::GET, "/api/entities/4wElC0mE1a", None, &[]).await;
        assert_eq!(get_status, StatusCode::OK);
        let rev1 = entity["revision"]
            .as_str()
            .expect("GET entity must return revision")
            .to_owned();
        assert!(rev1.starts_with("sha256:") && rev1.len() == 71);

        // Save with valid expectedRevision -> 200 OK + new revision.
        let mut updated_one = entity["file"].clone();
        updated_one["entity"]["blocks"]
            .as_array_mut()
            .expect("blocks")
            .push(json!({
                "id": "b1OcC1",
                "directive": "text",
                "children": [{
                    "kind": "field",
                    "name": "body",
                    "arguments": [{ "kind": "quoted", "value": "First concurrent edit" }]
                }]
            }));
        let (save_one_status, saved_one) = send_json(
            &router,
            Method::POST,
            "/api/entities/save",
            Some(json!({ "file": updated_one, "expectedRevision": rev1 })),
            &[],
        )
        .await;
        assert_eq!(save_one_status, StatusCode::OK);
        let rev2 = saved_one["revision"]
            .as_str()
            .expect("save must return updated revision")
            .to_owned();
        assert_ne!(rev2, rev1);

        // Save with stale expectedRevision -> 409 Conflict with structured expected/current revisions.
        let (conflict_status, conflict_body) = send_json(
            &router,
            Method::POST,
            "/api/entities/save",
            Some(json!({ "file": entity["file"], "expectedRevision": rev1 })),
            &[],
        )
        .await;
        assert_eq!(conflict_status, StatusCode::CONFLICT);
        assert_eq!(conflict_body["code"], json!("revision_conflict"));
        assert_eq!(conflict_body["expectedRevision"], json!(rev1));
        assert_eq!(conflict_body["currentRevision"], json!(rev2));
        assert!(conflict_body["message"]
            .as_str()
            .is_some_and(|message| !message.is_empty()));

        // Malformed expectedRevision -> 400 Bad Request with invalid_revision.
        let (invalid_status, invalid_body) = send_json(
            &router,
            Method::POST,
            "/api/entities/save",
            Some(json!({ "file": entity["file"], "expectedRevision": "not-a-sha256" })),
            &[],
        )
        .await;
        assert_eq!(invalid_status, StatusCode::BAD_REQUEST);
        assert_eq!(invalid_body["code"], json!("invalid_revision"));

        // External deletion of raw text file -> 409 Conflict with explicit currentRevision: null.
        fs::write(vault_dir.join("ephemeral.txt"), "before delete").expect("seed ephemeral.txt");
        let (open_txt_status, opened_txt) = send_json(
            &router,
            Method::POST,
            "/api/files/open",
            Some(json!({ "relativePath": "ephemeral.txt" })),
            &[],
        )
        .await;
        assert_eq!(open_txt_status, StatusCode::OK);
        let txt_rev = opened_txt["revision"]
            .as_str()
            .expect("raw_text revision")
            .to_owned();
        fs::remove_file(vault_dir.join("ephemeral.txt")).expect("delete ephemeral.txt");
        let (deleted_conflict_status, deleted_conflict_body) = send_json(
            &router,
            Method::POST,
            "/api/files/save-raw-text",
            Some(json!({
                "relativePath": "ephemeral.txt",
                "content": "stale save",
                "expectedRevision": txt_rev
            })),
            &[],
        )
        .await;
        assert_eq!(deleted_conflict_status, StatusCode::CONFLICT);
        assert_eq!(deleted_conflict_body["code"], json!("revision_conflict"));
        assert_eq!(deleted_conflict_body["expectedRevision"], json!(txt_rev));
        assert_eq!(deleted_conflict_body["currentRevision"], Value::Null);

        let _ = fs::remove_dir_all(&vault_dir);
    }

    #[tokio::test]
    async fn http_api_exposes_index_health_repair_degraded_commit_point_and_sse_events() {
        let vault_dir = unique_temp_dir("http-index-health-commit");
        let vault_str = vault_dir.to_str().expect("utf8 path").to_owned();
        let state = ServerState::new(RuntimeMode::LocalVault);
        state
            .configure_core_plugins_dir(&core_plugins_dir())
            .expect("core plugins must load");
        let router = build_router(state.clone());

        // 1. Open vault cleanly -> /health and /api/index/health report "current".
        let (open_status, opened_vault) = send_json(
            &router,
            Method::POST,
            "/api/vault/open",
            Some(json!({ "rawPath": vault_str, "seedIfEmpty": true })),
            &[],
        )
        .await;
        assert_eq!(open_status, StatusCode::OK);
        assert_eq!(opened_vault["indexHealth"]["status"], json!("current"));

        let (health_status, health_body) =
            send_json(&router, Method::GET, "/health", None, &[]).await;
        assert_eq!(health_status, StatusCode::OK);
        assert_eq!(health_body["indexStatus"], json!("current"));

        let (index_health_status, index_health_body) =
            send_json(&router, Method::GET, "/api/index/health", None, &[]).await;
        assert_eq!(index_health_status, StatusCode::OK);
        assert_eq!(index_health_body["status"], json!("current"));
        assert_eq!(index_health_body["recoveryRequired"], json!(false));

        // 2. Close vault, block index.sqlite3 with a directory, and reopen -> Degraded state.
        let db_path = state
            .core()
            .active_vault_db_dir()
            .expect("read active_vault_db_dir")
            .expect("open vault has db dir")
            .join("index.sqlite3");
        let (close_status, _) =
            send_json(&router, Method::POST, "/api/vault/close", None, &[]).await;
        assert_eq!(close_status, StatusCode::OK);

        let _ = fs::remove_file(&db_path);
        let _ = fs::remove_file(db_path.with_extension("sqlite3-wal"));
        let _ = fs::remove_file(db_path.with_extension("sqlite3-shm"));
        fs::create_dir_all(db_path.join("blocker")).expect("create sqlite blocker dir");

        let (degraded_open_status, degraded_vault) = send_json(
            &router,
            Method::POST,
            "/api/vault/open",
            Some(json!({ "rawPath": vault_str, "seedIfEmpty": false })),
            &[],
        )
        .await;
        assert_eq!(degraded_open_status, StatusCode::OK);
        assert_eq!(degraded_vault["indexHealth"]["status"], json!("degraded"));
        assert_eq!(
            degraded_vault["indexHealth"]["recoveryRequired"],
            json!(true)
        );

        let (degraded_probe_status, degraded_probe_body) =
            send_json(&router, Method::GET, "/health", None, &[]).await;
        assert_eq!(degraded_probe_status, StatusCode::OK);
        assert_eq!(degraded_probe_body["indexStatus"], json!("degraded"));

        // Index-dependent query returns 503 index_degraded.
        let (list_status, list_body) = send_json(
            &router,
            Method::POST,
            "/api/entities/list",
            Some(json!({ "filter": null })),
            &[],
        )
        .await;
        assert_eq!(list_status, StatusCode::SERVICE_UNAVAILABLE);
        assert_eq!(list_body["code"], json!("index_degraded"));

        // Stage 3 disk commit on /api/entities/save-raw-file still returns 200 OK with indexStatus "degraded"
        // (never a misleading HTTP 500 write abort).
        let welcome_path = "Welcome to Stratomicon.nom";
        let (open_file_status, opened_file) = send_json(
            &router,
            Method::POST,
            "/api/files/open",
            Some(json!({ "relativePath": welcome_path })),
            &[],
        )
        .await;
        assert_eq!(open_file_status, StatusCode::OK);
        assert_eq!(opened_file["kind"], json!("nom_entity"));
        let rev1 = opened_file["detail"]["revision"]
            .as_str()
            .expect("opened nom revision")
            .to_owned();
        let raw_updated = format!(
            "{}\n",
            opened_file["detail"]["rawNom"]
                .as_str()
                .expect("rawNom")
                .trim_end()
        );
        let raw_with_note = raw_updated.replacen(
            "\n}\n",
            "\n    text b1HtTp 2026-12-23T09:15:00Z {\n        body \"HTTP commit point while degraded\"\n    }\n}\n",
            1,
        );
        let (save_raw_status, save_raw_body) = send_json(
            &router,
            Method::POST,
            "/api/entities/save-raw-file",
            Some(json!({
                "relativePath": welcome_path,
                "rawSource": raw_with_note,
                "expectedRevision": rev1
            })),
            &[],
        )
        .await;
        assert_eq!(save_raw_status, StatusCode::OK);
        assert_eq!(save_raw_body["status"], json!("valid"));
        assert_eq!(save_raw_body["detail"]["indexStatus"], json!("degraded"));
        assert_ne!(save_raw_body["detail"]["revision"], json!(rev1));
        assert!(fs::read_to_string(vault_dir.join(welcome_path))
            .expect("disk file")
            .contains("HTTP commit point while degraded"));

        // 3. Remove blocker and call POST /api/index/repair -> restores "current" and emits SSE event.
        fs::remove_dir_all(&db_path).expect("remove sqlite blocker dir");
        let (repair_status, repair_body) = send_json(
            &router,
            Method::POST,
            "/api/index/repair",
            Some(json!({ "forceRebuild": false })),
            &[],
        )
        .await;
        assert_eq!(repair_status, StatusCode::OK);
        assert_eq!(repair_body["action"], json!("full_rebuild"));
        assert_eq!(repair_body["health"]["status"], json!("current"));
        assert_eq!(repair_body["health"]["recoveryRequired"], json!(false));

        // Verify GET /api/events?since=0 streams the index_health_changed SSE event frame.
        let sse_request = Request::builder()
            .method(Method::GET)
            .uri("/api/events?since=0")
            .body(Body::empty())
            .expect("SSE request");
        let sse_response = router
            .clone()
            .oneshot(sse_request)
            .await
            .expect("SSE oneshot");
        assert_eq!(sse_response.status(), StatusCode::OK);
        let mut sse_body = sse_response.into_body();
        let mut collected_sse = String::new();
        for _ in 0..32 {
            let next_frame =
                tokio::time::timeout(std::time::Duration::from_millis(250), sse_body.frame()).await;
            let Ok(Some(Ok(frame))) = next_frame else {
                break;
            };
            if let Some(chunk) = frame.data_ref() {
                collected_sse.push_str(&String::from_utf8_lossy(chunk));
                if collected_sse.contains("index_health_changed")
                    && collected_sse.contains("\"status\":\"current\"")
                {
                    break;
                }
            }
        }
        assert!(
            collected_sse.contains("index_health_changed")
                && collected_sse.contains("\"status\":\"current\""),
            "expected SSE stream to replay index_health_changed(current), got: {collected_sse}"
        );

        let _ = fs::remove_dir_all(&vault_dir);
    }

    #[tokio::test]
    async fn http_api_emits_sandbox_csp_on_active_docs_and_exempts_frontend() {
        let workspace = unique_temp_dir("http-active-doc-csp");
        let vault_dir = workspace.join("vault");
        let frontend_dir = workspace.join("frontend");
        let ext_plugin_dir = vault_dir
            .join(".stratomicon")
            .join("plugins")
            .join("ext-active");
        fs::create_dir_all(ext_plugin_dir.join("ui")).expect("create ext plugin dir");
        fs::create_dir_all(&frontend_dir).expect("create frontend dir");
        fs::write(
            frontend_dir.join("index.html"),
            "<!doctype html><h1>App</h1>",
        )
        .expect("write frontend index");
        fs::write(
            vault_dir.join("untrusted.html"),
            "<!doctype html><script>1</script>",
        )
        .expect("write vault html");
        fs::write(
            vault_dir.join("vector.svg"),
            "<svg xmlns=\"http://www.w3.org/2000/svg\"></svg>",
        )
        .expect("write vault svg");
        fs::write(
            ext_plugin_dir.join("plugin.nom"),
            concat!(
                "NOM 1.0.0\n\n",
                "plugin 7eXtHtTp01 2026-12-06T00:00:00Z {\n",
                "    plugin_spec 0.5.0\n",
                "    id ext-active\n",
                "    name \"External active\"\n",
                "    version 0.1.0\n",
                "    origin external\n",
                "    ui ui-main 2026-12-06T00:00:00Z {\n",
                "        entry \"ui/entry.js\"\n",
                "    }\n",
                "}\n",
            ),
        )
        .expect("write ext manifest");
        fs::write(ext_plugin_dir.join("ui").join("entry.js"), "export {};").expect("write js");
        fs::write(
            ext_plugin_dir.join("ui").join("frame.html"),
            "<!doctype html><script>1</script>",
        )
        .expect("write ext html");
        fs::write(
            ext_plugin_dir.join("ui").join("badge.svg"),
            "<svg xmlns=\"http://www.w3.org/2000/svg\"></svg>",
        )
        .expect("write ext svg");

        let state =
            ServerState::new(RuntimeMode::LocalVault).with_frontend_dir(Some(frontend_dir.clone()));
        state
            .configure_core_plugins_dir(&core_plugins_dir())
            .expect("load core plugins");
        let router = build_router(state);
        let vault_str = vault_dir.to_str().expect("utf8 path");
        let (open_status, _) = send_json(
            &router,
            Method::POST,
            "/api/vault/open",
            Some(json!({ "rawPath": vault_str, "seedIfEmpty": false })),
            &[],
        )
        .await;
        assert_eq!(open_status, StatusCode::OK);
        let (allow_status, _) = send_json(
            &router,
            Method::POST,
            "/api/plugins/external-allowed",
            Some(json!({ "allowed": true })),
            &[],
        )
        .await;
        assert_eq!(allow_status, StatusCode::OK);

        // Frontend index.html must stay free of sandbox CSP.
        let (index_status, index_headers, _) = send_raw(&router, Method::GET, "/", &[]).await;
        assert_eq!(index_status, StatusCode::OK);
        assert!(
            index_headers.get("content-security-policy").is_none(),
            "frontend index.html must not receive sandbox CSP"
        );

        // Vault raw HTML and SVG must emit sandbox CSP on GET, HEAD, and Range 206.
        for uri in ["/api/files/raw/untrusted.html", "/api/files/raw/vector.svg"] {
            for (method, req_headers) in [
                (Method::GET, &[][..]),
                (Method::HEAD, &[][..]),
                (Method::GET, &[("range", "bytes=0-15")][..]),
            ] {
                let (status, headers, body) =
                    send_raw(&router, method.clone(), uri, req_headers).await;
                assert!(status == StatusCode::OK || status == StatusCode::PARTIAL_CONTENT);
                if method == Method::HEAD {
                    assert_eq!(body, b"");
                }
                assert_eq!(
                    headers
                        .get("content-security-policy")
                        .and_then(|value| value.to_str().ok()),
                    Some("sandbox; default-src 'none'"),
                    "vault route `{uri}` ({method}) must emit sandbox CSP"
                );
            }
        }

        // External plugin active docs must always emit sandbox CSP.
        for ext_uri in [
            "/api/plugins/ext-active/assets/ui/frame.html",
            "/api/plugins/ext-active/assets/ui/badge.svg",
        ] {
            let (status, headers, _) = send_raw(&router, Method::GET, ext_uri, &[]).await;
            assert_eq!(status, StatusCode::OK);
            assert_eq!(
                headers
                    .get("content-security-policy")
                    .and_then(|value| value.to_str().ok()),
                Some("sandbox; default-src 'none'"),
                "external plugin asset `{ext_uri}` must emit sandbox CSP"
            );
        }

        let (head_asset_status, head_asset_headers, head_asset_body) = send_raw(
            &router,
            Method::HEAD,
            "/api/plugins/ext-active/assets/ui/frame.html",
            &[],
        )
        .await;
        assert_eq!(head_asset_status, StatusCode::OK);
        assert_eq!(head_asset_body, b"");
        assert_eq!(
            head_asset_headers
                .get("content-security-policy")
                .and_then(|value| value.to_str().ok()),
            Some("sandbox; default-src 'none'")
        );
        assert!(head_asset_headers.get(header::CONTENT_LENGTH).is_some());

        let _ = fs::remove_dir_all(&workspace);
    }

    #[tokio::test]
    async fn http_unknown_non_get_routes_return_json_404_instead_of_empty_405() {
        let frontend_dir = unique_temp_dir("fallback-404");
        fs::create_dir_all(&frontend_dir).expect("frontend dir");
        fs::write(frontend_dir.join("index.html"), "<!doctype html><p>ok</p>").expect("index.html");

        let state =
            ServerState::new(RuntimeMode::LocalVault).with_frontend_dir(Some(frontend_dir.clone()));
        let router = build_router(state);

        for (method, path) in [
            (Method::POST, "/api/does-not-exist"),
            (Method::DELETE, "/api/does-not-exist"),
            (Method::PUT, "/api/unknown-resource/sub"),
            (Method::PATCH, "/unknown/path"),
            (Method::DELETE, "/index.html"),
            (Method::GET, "/api/does-not-exist"),
        ] {
            let (status, body) = send_json(
                &router,
                method.clone(),
                path,
                None,
                &[("host", "127.0.0.1:3847")],
            )
            .await;
            assert_eq!(
                status,
                StatusCode::NOT_FOUND,
                "unknown route `{method} {path}` must return 404 Not Found"
            );
            assert_eq!(
                body["code"],
                json!("not_found"),
                "unknown route `{method} {path}` must return JSON not_found envelope"
            );
        }

        // Registered POST route hit with GET still returns 405 Method Not Allowed.
        let (wrong_method_status, _, _) = send_raw(
            &router,
            Method::GET,
            "/api/entities/create",
            &[("host", "127.0.0.1:3847")],
        )
        .await;
        assert_eq!(wrong_method_status, StatusCode::METHOD_NOT_ALLOWED);

        // HEAD on an existing static asset still strips the body cleanly.
        let (head_status, _, head_body) = send_raw(
            &router,
            Method::HEAD,
            "/index.html",
            &[("host", "127.0.0.1:3847")],
        )
        .await;
        assert_eq!(head_status, StatusCode::OK);
        assert_eq!(head_body, b"");

        let _ = fs::remove_dir_all(&frontend_dir);
    }

    #[tokio::test]
    async fn stalled_api_post_body_cancels_promptly_on_server_shutdown() {
        let state = ServerState::new(RuntimeMode::LocalVault);
        let handle =
            stratomicon_server::spawn_http_server("127.0.0.1:0".parse().expect("loopback"), state)
                .await
                .expect("spawn server");
        let address = handle.local_addr();

        let mut stalled = TcpStream::connect(address)
            .await
            .expect("connect stalled client");
        stalled
            .write_all(
                format!(
                    "POST /api/entities/list HTTP/1.1\r\nHost: 127.0.0.1:{}\r\nContent-Type: application/json\r\nContent-Length: 100\r\n\r\n{{",
                    address.port()
                )
                .as_bytes(),
            )
            .await
            .expect("write partial POST /api body");
        stalled.flush().await.expect("flush partial body");
        tokio::time::sleep(std::time::Duration::from_millis(30)).await;

        assert!(
            tokio::time::timeout(std::time::Duration::from_secs(1), handle.stop())
                .await
                .is_ok(),
            "RunningServerHandle::stop() must cancel stalled POST /api/* body reads promptly"
        );
        drop(stalled);
    }

    #[tokio::test]
    async fn http_create_binary_vault_file_endpoints_enforce_base64_permissions_and_mime() {
        let workspace = unique_temp_dir("create-binary-http");
        let vault_dir = workspace.join("vault");
        let (router, vault_str) = setup_seeded_router(&vault_dir);

        let (open_status, _) = send_json(
            &router,
            Method::POST,
            "/api/vault/open",
            Some(json!({ "rawPath": vault_str, "seedIfEmpty": false })),
            &[],
        )
        .await;
        assert_eq!(open_status, StatusCode::OK);

        let (create_status, created) = send_json(
            &router,
            Method::POST,
            "/api/files/create-binary",
            Some(json!({
                "relativePath": "assets/photo.webp",
                "bytesBase64": "UklGRg=="
            })),
            &[],
        )
        .await;
        assert_eq!(create_status, StatusCode::OK);
        assert_eq!(created["relativePath"], json!("assets/photo.webp"));
        assert_eq!(created["mimeType"], json!("image/webp"));
        assert_eq!(created["sizeBytes"], json!(4));

        let (dup_status, dup_body) = send_json(
            &router,
            Method::POST,
            "/api/files/create-binary",
            Some(json!({
                "relativePath": "assets/photo.webp",
                "bytesBase64": "UklGRg=="
            })),
            &[],
        )
        .await;
        assert_eq!(dup_status, StatusCode::CONFLICT);
        assert_eq!(dup_body["code"], json!("target_path_exists"));

        let (bad_b64_status, bad_b64_body) = send_json(
            &router,
            Method::POST,
            "/api/files/create-binary",
            Some(json!({
                "relativePath": "assets/bad.png",
                "bytesBase64": "bad!"
            })),
            &[],
        )
        .await;
        assert_eq!(bad_b64_status, StatusCode::BAD_REQUEST);
        assert_eq!(bad_b64_body["code"], json!("invalid_binary_content"));

        let (plugin_ok_status, plugin_created) = send_json(
            &router,
            Method::POST,
            "/api/plugins/files/create-binary",
            Some(json!({
                "pluginId": "app-docs",
                "relativePath": "assets/clip.avif",
                "bytesBase64": "AAAA"
            })),
            &[],
        )
        .await;
        assert_eq!(plugin_ok_status, StatusCode::OK);
        assert_eq!(plugin_created["mimeType"], json!("image/avif"));

        let (plugin_denied_status, plugin_denied) = send_json(
            &router,
            Method::POST,
            "/api/plugins/files/create-binary",
            Some(json!({
                "pluginId": "app-graph",
                "relativePath": "assets/denied.png",
                "bytesBase64": "AAAA"
            })),
            &[],
        )
        .await;
        assert_eq!(plugin_denied_status, StatusCode::FORBIDDEN);
        assert_eq!(plugin_denied["code"], json!("plugin_permission_denied"));

        // Uploads larger than the 4 MiB standard JSON cap (e.g. 3.5 MiB raw -> ~4.67 MiB Base64)
        // must succeed on dedicated binary endpoints while regular JSON routes remain capped at 4 MiB.
        let large_raw = vec![0x42u8; 3_670_016];
        let large_base64 = stratomicon_library::encode_base64(&large_raw);
        assert!(large_base64.len() > 4 * 1024 * 1024);

        let (large_status, large_created) = send_json(
            &router,
            Method::POST,
            "/api/files/create-binary",
            Some(json!({
                "relativePath": "assets/large.png",
                "bytesBase64": large_base64
            })),
            &[],
        )
        .await;
        assert_eq!(large_status, StatusCode::OK);
        assert_eq!(large_created["sizeBytes"], json!(3_670_016));

        let (denied_images_status, denied_images_body) = send_json(
            &router,
            Method::POST,
            "/api/plugins/files/create-binary",
            Some(json!({
                "pluginId": "app-graph",
                "relativePath": "assets/denied-plugin.png",
                "bytesBase64": large_base64
            })),
            &[],
        )
        .await;
        assert_eq!(denied_images_status, StatusCode::FORBIDDEN);
        assert_eq!(
            denied_images_body["code"],
            json!("plugin_permission_denied")
        );

        let (large_plugin_status, large_plugin_created) = send_json(
            &router,
            Method::POST,
            "/api/plugins/files/create-binary",
            Some(json!({
                "pluginId": "app-gallery",
                "relativePath": "assets/large-plugin.png",
                "bytesBase64": large_base64
            })),
            &[],
        )
        .await;
        assert_eq!(large_plugin_status, StatusCode::OK);
        assert_eq!(large_plugin_created["sizeBytes"], json!(3_670_016));

        let (regular_too_large_status, regular_too_large_body) = send_json(
            &router,
            Method::POST,
            "/api/entities/list",
            Some(json!({ "searchQuery": large_base64 })),
            &[],
        )
        .await;
        assert_eq!(regular_too_large_status, StatusCode::PAYLOAD_TOO_LARGE);
        assert_eq!(regular_too_large_body["code"], json!("payload_too_large"));

        let _ = fs::remove_dir_all(&workspace);
    }

    #[tokio::test]
    async fn http_api_supports_plugin_log_deltas_batches_files_telemetry_and_typed_fields() {
        let workspace = unique_temp_dir("http-app-log-v010");
        let settings_path = workspace.join(LOCAL_SETTINGS_FILE_NAME);
        let state = ServerState::new(RuntimeMode::LocalVault);
        state
            .configure_core_plugins_dir(&core_plugins_dir())
            .expect("core plugins load");
        let _ = state
            .configure_settings_path(&settings_path)
            .expect("settings initializes");
        let router = build_router(state);

        let (enable_status, _) = send_json(
            &router,
            Method::POST,
            "/api/settings/set",
            Some(json!({
                "scope": { "kind": "global", "name": "logging" },
                "key": "enabled",
                "value": true,
                "bucket": "device"
            })),
            &[],
        )
        .await;
        assert_eq!(enable_status, StatusCode::OK);

        // Non-string JSON field values must serialize cleanly without 400 deserialization errors.
        let (core_log_status, core_log_body) = send_json(
            &router,
            Method::POST,
            "/api/logs/event",
            Some(json!({
                "level": "info",
                "subsystem": "ui",
                "event": "ui.typed_fields",
                "fields": { "count": 42, "ok": true, "tags": ["a", "b"] },
                "message": "typed"
            })),
            &[],
        )
        .await;
        assert_eq!(core_log_status, StatusCode::OK);
        assert_eq!(core_log_body["recorded"], json!(true));

        let (snap_status, snap_body) = send_json(
            &router,
            Method::POST,
            "/api/plugins/logs/get",
            Some(json!({ "pluginId": "app-log" })),
            &[],
        )
        .await;
        assert_eq!(snap_status, StatusCode::OK);
        let initial_seq = snap_body["latestSeq"].as_u64().expect("latestSeq");
        assert!(initial_seq >= 1);

        let (batch_status, batch_body) = send_json(
            &router,
            Method::POST,
            "/api/plugins/logs/batch",
            Some(json!({
                "pluginId": "app-docs",
                "entries": [
                    {
                        "level": "warn",
                        "event": "docs.batch_warn",
                        "fields": { "retries": 3, "recovered": false },
                        "message": "batch entry"
                    }
                ]
            })),
            &[],
        )
        .await;
        assert_eq!(batch_status, StatusCode::OK);
        assert_eq!(batch_body["recordedCount"], json!(1));
        assert_eq!(batch_body["droppedCount"], json!(0));

        let (delta_status, delta_body) = send_json(
            &router,
            Method::POST,
            "/api/plugins/logs/since",
            Some(json!({ "pluginId": "app-log", "afterSeq": initial_seq })),
            &[],
        )
        .await;
        assert_eq!(delta_status, StatusCode::OK);
        assert_eq!(delta_body["reset"], json!(false));
        let delta_lines = delta_body["lines"].as_array().expect("delta lines");
        assert_eq!(delta_lines.len(), 1);
        assert_eq!(delta_lines[0]["event"], json!("docs.batch_warn"));
        assert_eq!(delta_lines[0]["fields"]["retries"], json!("3"));

        let (files_status, files_body) = send_json(
            &router,
            Method::POST,
            "/api/plugins/logs/files",
            Some(json!({ "pluginId": "app-log" })),
            &[],
        )
        .await;
        assert_eq!(files_status, StatusCode::OK);
        let files_arr = files_body.as_array().expect("files list");
        assert_ne!(files_arr.len(), 0);
        let file_name = files_arr[0]["fileName"].as_str().expect("fileName");

        let (read_status, read_body) = send_json(
            &router,
            Method::POST,
            "/api/plugins/logs/read-file",
            Some(json!({ "pluginId": "app-log", "fileName": file_name })),
            &[],
        )
        .await;
        assert_eq!(read_status, StatusCode::OK);
        assert_eq!(read_body["fileName"], json!(file_name));

        let (bad_file_status, bad_file_body) = send_json(
            &router,
            Method::POST,
            "/api/plugins/logs/read-file",
            Some(json!({ "pluginId": "app-log", "fileName": "../secret.log" })),
            &[],
        )
        .await;
        assert_eq!(bad_file_status, StatusCode::BAD_REQUEST);
        assert_eq!(bad_file_body["code"], json!("invalid_log_file_name"));

        let (reveal_status, reveal_body) = send_json(
            &router,
            Method::POST,
            "/api/plugins/logs/reveal-dir",
            Some(json!({ "pluginId": "app-log" })),
            &[],
        )
        .await;
        assert_eq!(reveal_status, StatusCode::NOT_IMPLEMENTED);
        assert_eq!(reveal_body["code"], json!("external_open_unsupported"));

        let (telem_status, telem_body) = send_json(
            &router,
            Method::POST,
            "/api/plugins/diagnostics/lock-telemetry",
            Some(json!({ "pluginId": "app-log" })),
            &[],
        )
        .await;
        assert_eq!(telem_status, StatusCode::OK);
        assert!(telem_body["overall"]["count"].as_u64().unwrap_or(0) >= 1);

        let (reset_status, reset_body) = send_json(
            &router,
            Method::POST,
            "/api/plugins/diagnostics/lock-telemetry/reset",
            Some(json!({ "pluginId": "app-log" })),
            &[],
        )
        .await;
        assert_eq!(reset_status, StatusCode::OK);
        assert_eq!(reset_body["overall"]["count"], json!(0));

        // Unprivileged plugin must receive 403 Forbidden.
        let (denied_status, denied_body) = send_json(
            &router,
            Method::POST,
            "/api/plugins/diagnostics/lock-telemetry",
            Some(json!({ "pluginId": "app-pdf" })),
            &[],
        )
        .await;
        assert_eq!(denied_status, StatusCode::FORBIDDEN);
        assert_eq!(denied_body["code"], json!("plugin_permission_denied"));

        let _ = fs::remove_dir_all(&workspace);
    }

    #[tokio::test]
    async fn dropped_previous_server_task_must_not_clobber_restarted_server_state() {
        use std::time::Duration;

        let state = ServerState::new(RuntimeMode::LocalVault);
        let loopback: std::net::SocketAddr = "127.0.0.1:0".parse().expect("loopback");

        let handle_one = stratomicon_server::spawn_http_server(loopback, state.clone())
            .await
            .expect("start server 1");
        let mut stalled_connection = TcpStream::connect(handle_one.local_addr())
            .await
            .expect("connect to server 1");
        stalled_connection
            .write_all(b"GET /health HTTP/1.1\r\nHost: 127.0.0.1\r\n")
            .await
            .expect("write partial headers");
        tokio::time::sleep(Duration::from_millis(30)).await;

        drop(handle_one);

        let handle_two = stratomicon_server::spawn_http_server(loopback, state.clone())
            .await
            .expect("start server 2");
        let address_two = handle_two.local_addr();

        drop(stalled_connection);
        tokio::time::sleep(Duration::from_millis(60)).await;

        let mut client = TcpStream::connect(address_two)
            .await
            .expect("connect to server 2");
        let request = format!(
            "POST /api/entities/list HTTP/1.1\r\nHost: {address_two}\r\nContent-Type: application/json\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{{}}"
        );
        client
            .write_all(request.as_bytes())
            .await
            .expect("write post");
        let mut response = String::new();
        client
            .read_to_string(&mut response)
            .await
            .expect("read response");

        assert!(
            !response.starts_with("HTTP/1.1 500"),
            "restarted server must not fail with 500 after prior handle dropped: {response}"
        );
        assert_eq!(
            state
                .get_server_status()
                .expect("server status")
                .listen_address,
            Some(address_two.to_string())
        );
        handle_two.stop().await;
    }

    #[tokio::test]
    async fn mcp_routes_return_500_state_unavailable_when_core_mutex_is_poisoned() {
        let shared_core = Arc::new(Mutex::new(CoreApi::new(RuntimeMode::LocalVault)));
        let state = ServerState::from_shared_core_with_mode(
            Arc::clone(&shared_core),
            ServerHostMode::Standalone,
        );
        let router = build_router(state);

        let poison_target = Arc::clone(&shared_core);
        let poison_handle = std::thread::spawn(move || {
            let guard = poison_target.lock().expect("lock before poison");
            assert!(
                guard.get_runtime_status().vault_path.is_some(),
                "intentional failure to poison core mutex"
            );
        });
        assert!(poison_handle.join().is_err());

        for method in [Method::POST, Method::GET] {
            let request = Request::builder()
                .method(method.clone())
                .uri("/mcp")
                .header(header::HOST, "127.0.0.1:3847")
                .header(header::CONTENT_TYPE, "application/json")
                .body(Body::empty())
                .expect("build request");
            let response = router.clone().oneshot(request).await.expect("oneshot");
            let status = response.status();
            let allow_header = response.headers().get(header::ALLOW).cloned();
            let bytes = response
                .into_body()
                .collect()
                .await
                .expect("body")
                .to_bytes();
            let body: Value = serde_json::from_slice(&bytes).expect("json error");

            assert_eq!(
                status,
                StatusCode::INTERNAL_SERVER_ERROR,
                "poisoned core on {method} /mcp must return 500"
            );
            assert_eq!(
                body["code"],
                json!("state_unavailable"),
                "poisoned core on {method} /mcp must return state_unavailable"
            );
            assert!(
                allow_header.is_none(),
                "500 response on {method} /mcp must not emit Allow header: {allow_header:?}"
            );
        }
    }

    #[tokio::test]
    async fn not_found_responses_must_not_emit_misleading_allow_headers_or_empty_405_on_root() {
        use stratomicon_protocol::{SettingsScopeDto, SettingsSetRequestDto};

        let state = ServerState::new(RuntimeMode::LocalVault);
        let _ = state
            .core()
            .settings_set(SettingsSetRequestDto {
                bucket: "device".to_owned(),
                expected_vault_epoch: None,
                key: "mcp_enabled".to_owned(),
                scope: SettingsScopeDto {
                    kind: "global".to_owned(),
                    name: "server".to_owned(),
                },
                value: json!(false),
            })
            .expect("disable mcp");
        let router = build_router(state);

        for method in [Method::GET, Method::DELETE, Method::HEAD] {
            let response = router
                .clone()
                .oneshot(
                    Request::builder()
                        .method(method.clone())
                        .uri("/mcp")
                        .header(header::HOST, "127.0.0.1:3847")
                        .body(Body::empty())
                        .expect("disabled /mcp request"),
                )
                .await
                .expect("oneshot");
            assert_eq!(response.status(), StatusCode::NOT_FOUND);
            assert!(
                response.headers().get(header::ALLOW).is_none(),
                "disabled {method} /mcp 404 must not advertise Allow: {:?}",
                response.headers().get(header::ALLOW)
            );
        }

        for (method, path) in [
            (Method::POST, "/api/does-not-exist"),
            (Method::DELETE, "/unknown"),
        ] {
            let response = router
                .clone()
                .oneshot(
                    Request::builder()
                        .method(method.clone())
                        .uri(path)
                        .header(header::HOST, "127.0.0.1:3847")
                        .body(Body::empty())
                        .expect("unmatched request"),
                )
                .await
                .expect("oneshot");
            assert_eq!(response.status(), StatusCode::NOT_FOUND);
            assert!(
                response.headers().get(header::ALLOW).is_none(),
                "unmatched {method} {path} 404 must not advertise Allow: {:?}",
                response.headers().get(header::ALLOW)
            );
        }

        let root_post_without_frontend = router
            .clone()
            .oneshot(
                Request::builder()
                    .method(Method::POST)
                    .uri("/")
                    .header(header::HOST, "127.0.0.1:3847")
                    .body(Body::empty())
                    .expect("POST /"),
            )
            .await
            .expect("oneshot");
        assert_eq!(root_post_without_frontend.status(), StatusCode::NOT_FOUND);
        assert!(root_post_without_frontend
            .headers()
            .get(header::ALLOW)
            .is_none());
        let root_post_bytes = root_post_without_frontend
            .into_body()
            .collect()
            .await
            .expect("collect root post body")
            .to_bytes();
        let root_post_json: Value =
            serde_json::from_slice(&root_post_bytes).expect("JSON 404 envelope");
        assert_eq!(root_post_json["code"], json!("not_found"));

        // When frontend_dir IS configured, POST / returns 405 with Allow: GET, HEAD and HEAD / strips body.
        let frontend_dir = unique_temp_dir("root-allow-405");
        fs::create_dir_all(&frontend_dir).expect("frontend dir");
        fs::write(frontend_dir.join("index.html"), "<!doctype html><p>ok</p>").expect("index");
        let frontend_router = build_router(
            ServerState::new(RuntimeMode::LocalVault).with_frontend_dir(Some(frontend_dir.clone())),
        );
        let root_post_with_frontend = frontend_router
            .clone()
            .oneshot(
                Request::builder()
                    .method(Method::POST)
                    .uri("/")
                    .header(header::HOST, "127.0.0.1:3847")
                    .body(Body::empty())
                    .expect("POST / with frontend"),
            )
            .await
            .expect("oneshot");
        assert_eq!(
            root_post_with_frontend.status(),
            StatusCode::METHOD_NOT_ALLOWED
        );
        assert_eq!(
            root_post_with_frontend
                .headers()
                .get(header::ALLOW)
                .and_then(|value| value.to_str().ok()),
            Some("GET, HEAD")
        );

        let (head_root_status, head_root_headers, head_root_body) = send_raw(
            &frontend_router,
            Method::HEAD,
            "/",
            &[("host", "127.0.0.1:3847")],
        )
        .await;
        assert_eq!(head_root_status, StatusCode::OK);
        assert_eq!(head_root_body, b"");
        assert!(head_root_headers.get(header::CONTENT_LENGTH).is_some());

        let _ = fs::remove_dir_all(&frontend_dir);
    }

    #[tokio::test]
    async fn http_server_entry_points_reject_non_loopback_bind_addresses() {
        use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr, SocketAddrV6};

        let rejected_addresses = [
            SocketAddr::new(IpAddr::V4(Ipv4Addr::UNSPECIFIED), 0),
            SocketAddr::new(IpAddr::V6(Ipv6Addr::UNSPECIFIED), 0),
            SocketAddr::new(IpAddr::V4(Ipv4Addr::new(127, 0, 0, 2)), 0),
            SocketAddr::V6(SocketAddrV6::new(Ipv6Addr::LOCALHOST, 0, 0, 1)),
        ];

        for rejected in rejected_addresses {
            let state = ServerState::new(RuntimeMode::LocalVault);
            let spawn_error =
                match stratomicon_server::spawn_http_server(rejected, state.clone()).await {
                    Ok(handle) => {
                        handle.stop().await;
                        None
                    }
                    Err(error) => Some(error),
                };
            assert_eq!(
                spawn_error.as_ref().map(ServerError::code),
                Some("invalid_bind_address"),
                "spawn_http_server must reject non-canonical bind address {rejected}"
            );

            let run_result = stratomicon_server::run_http_server(rejected, state).await;
            assert!(
                matches!(
                    run_result,
                    Err(ServerError::BadRequest {
                        code: "invalid_bind_address",
                        ..
                    })
                ),
                "run_http_server must reject {rejected}, got {run_result:?}"
            );
        }
    }

    #[tokio::test]
    async fn static_asset_if_none_match_evaluates_multiple_header_lines() {
        let dir = unique_temp_dir("inm-multi-static");
        fs::create_dir_all(&dir).expect("create temp frontend dir");
        fs::write(dir.join("index.html"), "<!doctype html><title>ok</title>").expect("write index");

        let state = ServerState::new(RuntimeMode::LocalVault).with_frontend_dir(Some(dir.clone()));
        let router = build_router(state);

        let (first_status, first_headers, _) =
            send_raw(&router, Method::GET, "/", &[("host", "127.0.0.1:3847")]).await;
        assert_eq!(first_status, StatusCode::OK);
        let etag = first_headers
            .get(header::ETAG)
            .expect("etag")
            .to_str()
            .expect("utf8 etag")
            .to_owned();

        let second = router
            .oneshot(
                Request::builder()
                    .method(Method::GET)
                    .uri("/")
                    .header(header::HOST, "127.0.0.1:3847")
                    .header(header::IF_NONE_MATCH, "\"stale-etag\"")
                    .header(header::IF_NONE_MATCH, etag)
                    .body(Body::empty())
                    .expect("conditional GET /"),
            )
            .await
            .expect("oneshot");

        let _ = fs::remove_dir_all(&dir);
        assert_eq!(
            second.status(),
            StatusCode::NOT_MODIFIED,
            "multiple If-None-Match header lines must evaluate all tags per RFC 9110"
        );
    }

    #[tokio::test]
    async fn raw_vault_file_and_plugin_asset_honor_rfc9110_multi_header_range_and_if_none_match() {
        let temp_vault = unique_temp_dir("multi-header-range-inm");
        fs::create_dir_all(&temp_vault).expect("vault dir");
        let pdf_bytes = b"%PDF-1.4\n0123456789abcdef";
        fs::write(temp_vault.join("manual.pdf"), pdf_bytes).expect("write manual.pdf");

        let (router, vault_str) = setup_seeded_router(&temp_vault);
        let (open_status, _) = send_json(
            &router,
            Method::POST,
            "/api/vault/open",
            Some(json!({ "rawPath": vault_str, "seedIfEmpty": false })),
            &[],
        )
        .await;
        assert_eq!(open_status, StatusCode::OK);

        for uri in [
            "/api/files/raw/manual.pdf",
            "/api/plugins/app-pdf/assets/ui/app-pdf.js",
        ] {
            let (full_status, full_headers, full_body) =
                send_raw(&router, Method::GET, uri, &[("host", "127.0.0.1:3847")]).await;
            assert_eq!(full_status, StatusCode::OK, "initial GET {uri}");
            let live_etag = full_headers
                .get(header::ETAG)
                .expect("live etag")
                .to_str()
                .expect("utf8 etag")
                .to_owned();

            // 1. Multiple Range headers must fall back to 200 OK full content, not 206.
            let multi_range_resp = router
                .clone()
                .oneshot(
                    Request::builder()
                        .method(Method::GET)
                        .uri(uri)
                        .header(header::HOST, "127.0.0.1:3847")
                        .header(header::RANGE, "bytes=0-3")
                        .header(header::RANGE, "bytes=10-15")
                        .body(Body::empty())
                        .expect("multi-range request"),
                )
                .await
                .expect("oneshot");
            assert_eq!(
                multi_range_resp.status(),
                StatusCode::OK,
                "duplicate Range headers on {uri} must fall back to 200 OK"
            );
            let multi_range_body = multi_range_resp
                .into_body()
                .collect()
                .await
                .expect("collect body")
                .to_bytes();
            assert_eq!(multi_range_body.len(), full_body.len());

            // 2. Multiple If-None-Match headers matching on the second line must take precedence
            //    over Range and return 304 Not Modified with empty body.
            let multi_inm_resp = router
                .clone()
                .oneshot(
                    Request::builder()
                        .method(Method::GET)
                        .uri(uri)
                        .header(header::HOST, "127.0.0.1:3847")
                        .header(header::IF_NONE_MATCH, "\"stale\"")
                        .header(header::IF_NONE_MATCH, live_etag)
                        .header(header::RANGE, "bytes=0-3")
                        .body(Body::empty())
                        .expect("multi-inm request"),
                )
                .await
                .expect("oneshot");
            assert_eq!(
                multi_inm_resp.status(),
                StatusCode::NOT_MODIFIED,
                "multiple If-None-Match headers on {uri} must return 304 over Range"
            );
            let multi_inm_body = multi_inm_resp
                .into_body()
                .collect()
                .await
                .expect("collect 304 body")
                .to_bytes();
            assert!(multi_inm_body.is_empty());
        }

        let _ = fs::remove_dir_all(&temp_vault);
    }

    #[tokio::test]
    async fn http_index_repair_accepts_explicit_null_force_rebuild_and_open_vault_fails_closed() {
        let temp_vault = unique_temp_dir("repair-null-and-open-empty");
        let (router, vault_str) = setup_seeded_router(&temp_vault);

        // w3-1 HTTP parity: POST /api/vault/open with {} must fail closed with empty_vault_path.
        let (empty_open_status, empty_open_body) = send_json(
            &router,
            Method::POST,
            "/api/vault/open",
            Some(json!({})),
            &[("host", "127.0.0.1:3847")],
        )
        .await;
        assert_eq!(empty_open_status, StatusCode::BAD_REQUEST);
        assert_eq!(empty_open_body["code"], json!("empty_vault_path"));

        let (open_status, _) = send_json(
            &router,
            Method::POST,
            "/api/vault/open",
            Some(json!({ "rawPath": vault_str, "seedIfEmpty": false })),
            &[],
        )
        .await;
        assert_eq!(open_status, StatusCode::OK);

        // w3-15: POST /api/index/repair with explicit { "forceRebuild": null } defaults to false.
        let (repair_status, repair_body) = send_json(
            &router,
            Method::POST,
            "/api/index/repair",
            Some(json!({ "forceRebuild": null })),
            &[("host", "127.0.0.1:3847")],
        )
        .await;
        assert_eq!(
            repair_status,
            StatusCode::OK,
            "POST /api/index/repair with forceRebuild: null must default to false: {repair_body}"
        );
        assert_eq!(repair_body["action"], json!("none"));

        let _ = fs::remove_dir_all(&temp_vault);
    }

    #[tokio::test]
    async fn raw_vault_file_and_plugin_asset_enforce_rfc9110_if_range_semantics() {
        let root = unique_temp_dir("if-range-rfc9110");
        let vault_directory = root.join("vault");
        let plugins_root = root.join("plugins");
        let probe_plugin_directory = plugins_root.join("range-probe");
        fs::create_dir_all(&vault_directory).expect("create vault");
        fs::create_dir_all(probe_plugin_directory.join("ui")).expect("create plugin ui directory");
        fs::write(vault_directory.join("sample.bin"), b"0123456789abcdef")
            .expect("write vault file");
        fs::write(
            probe_plugin_directory.join("plugin.nom"),
            concat!(
                "NOM 1.0.0\n\n",
                "plugin 7iFrAnGe01 2026-12-06T00:00:00Z {\n",
                "    plugin_spec 0.5.0\n",
                "    id range-probe\n",
                "    name \"Range probe\"\n",
                "    version 0.1.0\n",
                "    description \"If-Range conformance fixture.\"\n",
                "    origin core\n",
                "    required true\n",
                "}\n",
            ),
        )
        .expect("write plugin.nom");
        fs::write(
            probe_plugin_directory.join("ui/data.bin"),
            b"abcdefghijklmnop",
        )
        .expect("write plugin asset");

        let state = ServerState::new(RuntimeMode::LocalVault);
        state
            .configure_core_plugins_dir(&plugins_root)
            .expect("load fixture plugin");
        let _ = state
            .open_vault(Some(vault_directory.to_str().expect("utf8")), false)
            .expect("open vault");
        let router = build_router(state);

        // Fetch live validators for both endpoints.
        let (vault_init_status, vault_init_headers, _) = send_raw(
            &router,
            Method::GET,
            "/api/files/raw/sample.bin",
            &[("host", "127.0.0.1:3847")],
        )
        .await;
        assert_eq!(vault_init_status, StatusCode::OK);
        let vault_weak_etag = vault_init_headers
            .get(header::ETAG)
            .and_then(|value| value.to_str().ok())
            .expect("vault weak etag")
            .to_owned();

        let (asset_init_status, asset_init_headers, _) = send_raw(
            &router,
            Method::GET,
            "/api/plugins/range-probe/assets/ui/data.bin",
            &[("host", "127.0.0.1:3847")],
        )
        .await;
        assert_eq!(asset_init_status, StatusCode::OK);
        let asset_strong_etag = asset_init_headers
            .get(header::ETAG)
            .and_then(|value| value.to_str().ok())
            .expect("plugin strong etag")
            .to_owned();

        // 1. Vault file (weak ETag only): any If-Range fails strong comparison -> ignore Range (200 OK).
        for (if_range_value, range_value) in [
            ("\"stale-etag\"", "bytes=4-7"),
            ("\"stale-etag\"", "bytes=999-1000"),
            (vault_weak_etag.as_str(), "bytes=4-7"),
            ("Wed, 21 Oct 2026 07:28:00 GMT", "bytes=4-7"),
        ] {
            let (vault_status, _, vault_body) = send_raw(
                &router,
                Method::GET,
                "/api/files/raw/sample.bin",
                &[
                    ("host", "127.0.0.1:3847"),
                    ("range", range_value),
                    ("if-range", if_range_value),
                ],
            )
            .await;
            assert_eq!(
                vault_status, StatusCode::OK,
                "vault GET with If-Range `{if_range_value}` + Range `{range_value}` must return 200 OK"
            );
            assert_eq!(vault_body, b"0123456789abcdef");

            let (vault_head_status, vault_head_headers, vault_head_body) = send_raw(
                &router,
                Method::HEAD,
                "/api/files/raw/sample.bin",
                &[
                    ("host", "127.0.0.1:3847"),
                    ("range", range_value),
                    ("if-range", if_range_value),
                ],
            )
            .await;
            assert_eq!(vault_head_status, StatusCode::OK);
            assert_eq!(vault_head_body, b"");
            assert_eq!(
                vault_head_headers
                    .get(header::CONTENT_LENGTH)
                    .and_then(|value| value.to_str().ok()),
                Some("16")
            );
        }

        // Vault file: If-None-Match takes precedence over If-Range + Range -> 304 Not Modified.
        let (vault_304_status, _, vault_304_body) = send_raw(
            &router,
            Method::GET,
            "/api/files/raw/sample.bin",
            &[
                ("host", "127.0.0.1:3847"),
                ("if-none-match", vault_weak_etag.as_str()),
                ("if-range", "\"stale-etag\""),
                ("range", "bytes=4-7"),
            ],
        )
        .await;
        assert_eq!(vault_304_status, StatusCode::NOT_MODIFIED);
        assert_eq!(vault_304_body, b"");

        // 2. Plugin asset (strong ETag): mismatched, weak, HTTP-date, or duplicate If-Range ignores Range.
        let weak_asset_etag = format!("W/{asset_strong_etag}");
        for (if_range_value, range_value) in [
            ("\"stale-etag\"", "bytes=4-7"),
            ("\"stale-etag\"", "bytes=999-1000"),
            (weak_asset_etag.as_str(), "bytes=4-7"),
            ("Wed, 21 Oct 2026 07:28:00 GMT", "bytes=4-7"),
        ] {
            let (asset_status, _, asset_body) = send_raw(
                &router,
                Method::GET,
                "/api/plugins/range-probe/assets/ui/data.bin",
                &[
                    ("host", "127.0.0.1:3847"),
                    ("range", range_value),
                    ("if-range", if_range_value),
                ],
            )
            .await;
            assert_eq!(
                asset_status, StatusCode::OK,
                "plugin asset GET with non-matching If-Range `{if_range_value}` + Range `{range_value}` must return 200 OK"
            );
            assert_eq!(asset_body, b"abcdefghijklmnop");

            let (asset_head_status, asset_head_headers, asset_head_body) = send_raw(
                &router,
                Method::HEAD,
                "/api/plugins/range-probe/assets/ui/data.bin",
                &[
                    ("host", "127.0.0.1:3847"),
                    ("range", range_value),
                    ("if-range", if_range_value),
                ],
            )
            .await;
            assert_eq!(asset_head_status, StatusCode::OK);
            assert_eq!(asset_head_body, b"");
            assert_eq!(
                asset_head_headers
                    .get(header::CONTENT_LENGTH)
                    .and_then(|value| value.to_str().ok()),
                Some("16")
            );
        }

        // Duplicate If-Range headers must fail closed and serve full 200 OK.
        let duplicate_if_range_response = router
            .clone()
            .oneshot(
                Request::builder()
                    .method(Method::GET)
                    .uri("/api/plugins/range-probe/assets/ui/data.bin")
                    .header(header::HOST, "127.0.0.1:3847")
                    .header(header::RANGE, "bytes=4-7")
                    .header(header::IF_RANGE, asset_strong_etag.as_str())
                    .header(header::IF_RANGE, "\"stale-etag\"")
                    .body(Body::empty())
                    .expect("duplicate if-range request"),
            )
            .await
            .expect("oneshot");
        assert_eq!(duplicate_if_range_response.status(), StatusCode::OK);
        let duplicate_if_range_body = duplicate_if_range_response
            .into_body()
            .collect()
            .await
            .expect("collect duplicate if-range body")
            .to_bytes();
        assert_eq!(duplicate_if_range_body.as_ref(), b"abcdefghijklmnop");

        // Matching strong If-Range honors Range (206 for valid range, 416 for unsatisfiable range).
        let (matched_status, matched_headers, matched_body) = send_raw(
            &router,
            Method::GET,
            "/api/plugins/range-probe/assets/ui/data.bin",
            &[
                ("host", "127.0.0.1:3847"),
                ("range", "bytes=4-7"),
                ("if-range", asset_strong_etag.as_str()),
            ],
        )
        .await;
        assert_eq!(matched_status, StatusCode::PARTIAL_CONTENT);
        assert_eq!(matched_body, b"efgh");
        assert_eq!(
            matched_headers
                .get(header::CONTENT_RANGE)
                .and_then(|value| value.to_str().ok()),
            Some("bytes 4-7/16")
        );

        let (matched_head_status, matched_head_headers, matched_head_body) = send_raw(
            &router,
            Method::HEAD,
            "/api/plugins/range-probe/assets/ui/data.bin",
            &[
                ("host", "127.0.0.1:3847"),
                ("range", "bytes=4-7"),
                ("if-range", asset_strong_etag.as_str()),
            ],
        )
        .await;
        assert_eq!(matched_head_status, StatusCode::PARTIAL_CONTENT);
        assert_eq!(matched_head_body, b"");
        assert_eq!(
            matched_head_headers
                .get(header::CONTENT_LENGTH)
                .and_then(|value| value.to_str().ok()),
            Some("4")
        );

        let (matched_416_status, _, _) = send_raw(
            &router,
            Method::GET,
            "/api/plugins/range-probe/assets/ui/data.bin",
            &[
                ("host", "127.0.0.1:3847"),
                ("range", "bytes=999-1000"),
                ("if-range", asset_strong_etag.as_str()),
            ],
        )
        .await;
        assert_eq!(matched_416_status, StatusCode::RANGE_NOT_SATISFIABLE);

        // Plugin asset: If-None-Match takes precedence over If-Range + Range -> 304 Not Modified.
        let (asset_304_status, _, asset_304_body) = send_raw(
            &router,
            Method::GET,
            "/api/plugins/range-probe/assets/ui/data.bin",
            &[
                ("host", "127.0.0.1:3847"),
                ("if-none-match", asset_strong_etag.as_str()),
                ("if-range", "\"stale-etag\""),
                ("range", "bytes=4-7"),
            ],
        )
        .await;
        assert_eq!(asset_304_status, StatusCode::NOT_MODIFIED);
        assert_eq!(asset_304_body, b"");

        let _ = fs::remove_dir_all(&root);
    }

    #[tokio::test]
    async fn zero_arg_post_routes_reject_oversized_and_malformed_bodies_before_mutating_state() {
        let vault_directory = unique_temp_dir("oversized-zero-arg-post");
        fs::create_dir_all(&vault_directory).expect("create vault directory");
        let state = ServerState::new(RuntimeMode::LocalVault);
        state
            .configure_core_plugins_dir(&core_plugins_dir())
            .expect("core plugins");
        let _ = state
            .open_vault(Some(vault_directory.to_str().expect("utf8")), true)
            .expect("open vault");
        // Seed one local version history snapshot so we can prove purge-vault did not run.
        let created = state
            .core()
            .create_raw_text_file("note.txt", "before")
            .expect("create note.txt");
        let _ = state
            .core()
            .save_raw_text_file("note.txt", "after", &created.revision)
            .expect("update note.txt to capture history");
        let initial_history_count = state
            .core()
            .list_document_history(stratomicon_protocol::ListDocumentHistoryRequestDto::default())
            .expect("list history")
            .entries
            .len();
        assert!(
            initial_history_count >= 1,
            "fixture must contain at least one history snapshot"
        );

        let router = build_router(state.clone());

        let zero_arg_routes = [
            "/api/index/rebuild",
            "/api/history/purge-vault",
            "/api/plugins/reload",
            "/api/sync/trigger",
            "/api/runtime/trim-memory",
            "/api/logs/clear",
            "/api/diagnostics/lock-telemetry/reset",
            "/api/workspace-state/clear",
            "/api/vault/close",
        ];

        for path in zero_arg_routes {
            let oversized = vec![b' '; MAX_HTTP_BODY_BYTES + 1];
            let oversized_request = Request::builder()
                .method(Method::POST)
                .uri(path)
                .header(header::HOST, "127.0.0.1:3847")
                .header(header::CONTENT_TYPE, "application/json")
                .header(header::CONTENT_LENGTH, oversized.len())
                .body(Body::from(oversized))
                .expect("build oversized POST request");
            let oversized_response = router
                .clone()
                .oneshot(oversized_request)
                .await
                .expect("router oneshot");
            assert_eq!(
                oversized_response.status(),
                StatusCode::PAYLOAD_TOO_LARGE,
                "POST {path} with > MAX_HTTP_BODY_BYTES must return 413 Payload Too Large"
            );
            let oversized_bytes = oversized_response
                .into_body()
                .collect()
                .await
                .expect("collect response body")
                .to_bytes();
            let oversized_envelope: Value =
                serde_json::from_slice(&oversized_bytes).expect("valid JSON error envelope");
            assert_eq!(oversized_envelope["code"], json!("payload_too_large"));

            for invalid_body in [b"not-json".as_slice(), b"{\"extra\":true}".as_slice()] {
                let malformed_request = Request::builder()
                    .method(Method::POST)
                    .uri(path)
                    .header(header::HOST, "127.0.0.1:3847")
                    .header(header::CONTENT_TYPE, "application/json")
                    .body(Body::from(invalid_body))
                    .expect("build malformed POST request");
                let malformed_response = router
                    .clone()
                    .oneshot(malformed_request)
                    .await
                    .expect("router oneshot");
                assert_eq!(
                    malformed_response.status(),
                    StatusCode::BAD_REQUEST,
                    "POST {path} with invalid body must return 400 Bad Request"
                );
                let malformed_bytes = malformed_response
                    .into_body()
                    .collect()
                    .await
                    .expect("collect malformed response")
                    .to_bytes();
                let malformed_envelope: Value =
                    serde_json::from_slice(&malformed_bytes).expect("valid JSON error envelope");
                assert_eq!(malformed_envelope["code"], json!("invalid_json_payload"));
            }
        }

        // Verify vault remained open and history snapshots remained intact after rejected requests.
        assert!(state.is_vault_open().expect("vault must still be open"));
        let after_history_count = state
            .core()
            .list_document_history(stratomicon_protocol::ListDocumentHistoryRequestDto::default())
            .expect("list history after rejections")
            .entries
            .len();
        assert_eq!(
            after_history_count, initial_history_count,
            "rejected POST /api/history/purge-vault must not purge history"
        );

        let _ = fs::remove_dir_all(&vault_directory);
    }

    #[tokio::test]
    async fn http_get_vault_snapshot_returns_over_200_entities_untruncated_and_rejects_closed_vault(
    ) {
        let state = ServerState::new(RuntimeMode::LocalVault);
        let router = build_router(state.clone());

        let closed_request = Request::builder()
            .method(Method::GET)
            .uri("/api/vault/snapshot")
            .header(header::HOST, "127.0.0.1:3847")
            .body(Body::empty())
            .expect("build closed snapshot request");
        let closed_response = router
            .clone()
            .oneshot(closed_request)
            .await
            .expect("router oneshot closed");
        assert_eq!(closed_response.status(), StatusCode::BAD_REQUEST);
        let closed_bytes = closed_response
            .into_body()
            .collect()
            .await
            .expect("collect closed body")
            .to_bytes();
        let closed_json: Value =
            serde_json::from_slice(&closed_bytes).expect("parse closed error envelope");
        assert_eq!(closed_json["code"], json!("vault_not_open"));

        let vault_dir = unique_temp_dir("http-vault-snapshot-206");
        fs::create_dir_all(vault_dir.join("notes")).expect("create notes directory");
        let total_entities: usize = 206;
        for index in 0..total_entities {
            let entity_id = format!("4hTpSn{index:04}");
            let file_path = vault_dir.join("notes").join(format!("Note {index:03}.nom"));
            let source = format!(
                "NOM 1.0.0\n\nrecord {entity_id} 2026-12-06T12:00:00Z {{\n    tags \"batch\"\n}}\n"
            );
            fs::write(&file_path, source).expect("write seeded entity");
        }

        let vault_str = vault_dir.to_str().expect("utf8 vault path");
        state
            .open_vault(Some(vault_str), false)
            .expect("open seeded vault");
        state.core().rebuild_index().expect("rebuild index");

        let open_request = Request::builder()
            .method(Method::GET)
            .uri("/api/vault/snapshot")
            .header(header::HOST, "127.0.0.1:3847")
            .body(Body::empty())
            .expect("build open snapshot request");
        let open_response = router
            .oneshot(open_request)
            .await
            .expect("router oneshot open");
        assert_eq!(open_response.status(), StatusCode::OK);
        let open_bytes = open_response
            .into_body()
            .collect()
            .await
            .expect("collect open snapshot body")
            .to_bytes();
        let snapshot_json: Value =
            serde_json::from_slice(&open_bytes).expect("parse snapshot json");
        let entities = snapshot_json["entities"]
            .as_array()
            .expect("snapshot entities array");
        assert_eq!(
            entities.len(),
            total_entities,
            "GET /api/vault/snapshot must return all >200 entities without truncation"
        );
        assert_eq!(
            snapshot_json["stats"]["entityCount"],
            json!(total_entities),
            "snapshot stats.entityCount must match all indexed entities"
        );

        let _ = fs::remove_dir_all(&vault_dir);
    }

    #[tokio::test]
    async fn http_api_persists_resets_and_validates_device_local_context_menus_via_settings() {
        let workspace = unique_temp_dir("context-menus-http");
        let settings_path = workspace.join(LOCAL_SETTINGS_FILE_NAME);
        let state = ServerState::new(RuntimeMode::LocalVault);
        state
            .configure_settings_path(&settings_path)
            .expect("settings.json must attach");
        let router = build_router(state);

        let (initial_status, initial_body) = send_json(
            &router,
            Method::POST,
            "/api/settings/get",
            Some(json!({
                "scope": { "kind": "global", "name": "context-menus" },
                "view": "device"
            })),
            &[],
        )
        .await;
        assert_eq!(initial_status, StatusCode::OK);
        assert_eq!(initial_body["entries"], json!({}));

        let payload = json!({
            "scope": { "kind": "global", "name": "context-menus" },
            "bucket": "device",
            "entries": [
                { "key": "version", "value": 1 },
                {
                    "key": "profiles",
                    "value": {
                        "custom": {
                            "items": [
                                {
                                    "id": "slot-context",
                                    "kind": "context_slot",
                                    "label": "Context",
                                    "shortLabel": "Context",
                                    "icon": "edit",
                                    "angle": 270
                                },
                                {
                                    "id": "act-settings",
                                    "kind": "action",
                                    "actionId": "shell:open-settings",
                                    "label": "Open settings",
                                    "shortLabel": "Settings",
                                    "icon": "settings",
                                    "angle": 90
                                }
                            ]
                        }
                    }
                }
            ]
        });
        let (save_status, save_body) = send_json(
            &router,
            Method::POST,
            "/api/settings/set-batch",
            Some(payload),
            &[],
        )
        .await;
        assert_eq!(save_status, StatusCode::OK);
        assert_eq!(
            save_body["effectiveEntries"]["profiles"]["custom"]["items"][1]["actionId"],
            json!("shell:open-settings")
        );
        assert!(settings_path.is_file());

        // Rejects invalid version with 400 context_menus_invalid_payload.
        let (bad_status, bad_body) = send_json(
            &router,
            Method::POST,
            "/api/settings/set",
            Some(json!({
                "scope": { "kind": "global", "name": "context-menus" },
                "key": "version",
                "value": 99,
                "bucket": "device"
            })),
            &[],
        )
        .await;
        assert_eq!(bad_status, StatusCode::BAD_REQUEST);
        assert_eq!(bad_body["code"], json!("context_menus_invalid_payload"));

        // Resets cleanly back to empty device scope.
        let (reset_status, reset_body) = send_json(
            &router,
            Method::POST,
            "/api/settings/reset-scope",
            Some(json!({
                "scope": { "kind": "global", "name": "context-menus" },
                "bucket": "device"
            })),
            &[],
        )
        .await;
        assert_eq!(reset_status, StatusCode::OK);
        assert_eq!(reset_body["bucketEntries"], json!({}));

        let _ = fs::remove_dir_all(&workspace);
    }

    #[tokio::test]
    async fn raw_vault_javascript_files_downgrade_to_text_plain_while_plugin_and_static_preserve() {
        let workspace = unique_temp_dir("js-mime-downgrade");
        let vault_dir = workspace.join("vault");
        let frontend_dir = workspace.join("frontend");
        fs::create_dir_all(&vault_dir).expect("create vault dir");
        fs::create_dir_all(&frontend_dir).expect("create frontend dir");
        fs::write(vault_dir.join("untrusted.js"), "alert('vault-js');").expect("write vault js");
        fs::write(vault_dir.join("module.mjs"), "export default 1;").expect("write vault mjs");
        fs::write(frontend_dir.join("app.js"), "export const boot = true;")
            .expect("write frontend js");
        fs::write(frontend_dir.join("mod.mjs"), "export const mod = true;")
            .expect("write frontend mjs");

        let state =
            ServerState::new(RuntimeMode::LocalVault).with_frontend_dir(Some(frontend_dir.clone()));
        state
            .configure_core_plugins_dir(&core_plugins_dir())
            .expect("load core plugins");
        let _ = state
            .open_vault(Some(vault_dir.to_str().expect("utf8 vault")), false)
            .expect("open vault");
        let router = build_router(state);

        // Untrusted /api/files/raw/* must downgrade .js and .mjs to text/plain + nosniff.
        for uri in ["/api/files/raw/untrusted.js", "/api/files/raw/module.mjs"] {
            for method in [Method::GET, Method::HEAD] {
                let (status, headers, body) =
                    send_raw(&router, method.clone(), uri, &[("host", "127.0.0.1:3847")]).await;
                assert_eq!(status, StatusCode::OK, "{method} {uri}");
                assert_eq!(
                    headers
                        .get(header::CONTENT_TYPE)
                        .and_then(|value| value.to_str().ok()),
                    Some("text/plain; charset=utf-8"),
                    "{method} {uri} must downgrade JS MIME to text/plain"
                );
                assert_eq!(
                    headers
                        .get("x-content-type-options")
                        .and_then(|value| value.to_str().ok()),
                    Some("nosniff")
                );
                if method == Method::HEAD {
                    assert_eq!(body.as_slice(), b"");
                }
            }

            let (partial_status, partial_headers, _) = send_raw(
                &router,
                Method::GET,
                uri,
                &[("host", "127.0.0.1:3847"), ("range", "bytes=0-3")],
            )
            .await;
            assert_eq!(partial_status, StatusCode::PARTIAL_CONTENT);
            assert_eq!(
                partial_headers
                    .get(header::CONTENT_TYPE)
                    .and_then(|value| value.to_str().ok()),
                Some("text/plain; charset=utf-8"),
                "206 {uri} must downgrade JS MIME to text/plain"
            );
        }

        // Verified plugin assets and static frontend assets must strictly preserve text/javascript.
        for trusted_uri in [
            "/api/plugins/app-pdf/assets/ui/app-pdf.js",
            "/app.js",
            "/mod.mjs",
        ] {
            let (status, headers, _) = send_raw(
                &router,
                Method::GET,
                trusted_uri,
                &[("host", "127.0.0.1:3847")],
            )
            .await;
            assert_eq!(status, StatusCode::OK, "GET {trusted_uri}");
            assert_eq!(
                headers
                    .get(header::CONTENT_TYPE)
                    .and_then(|value| value.to_str().ok()),
                Some("text/javascript; charset=utf-8"),
                "GET {trusted_uri} must preserve text/javascript"
            );
        }

        let _ = fs::remove_dir_all(&workspace);
    }

    #[tokio::test]
    async fn http_post_plugins_reload_refreshes_external_plugins_and_preserves_state_on_broken_manifest(
    ) {
        let workspace = unique_temp_dir("http-plugins-reload");
        let vault_dir = workspace.join("vault");
        let ext_dir = vault_dir
            .join(".stratomicon")
            .join("plugins")
            .join("live-ext");
        fs::create_dir_all(ext_dir.join("ui")).expect("create live-ext ui");
        let valid_manifest = concat!(
            "NOM 1.0.0\n\n",
            "plugin 9hTtPrLd01 2026-12-30T00:00:00Z {\n",
            "    plugin_spec 0.5.0\n",
            "    id live-ext\n",
            "    name \"Live HTTP ext\"\n",
            "    version 0.1.0\n",
            "    origin external\n",
            "    ui ui-main 2026-12-30T00:00:00Z {\n",
            "        entry \"ui/entry.js\"\n",
            "    }\n",
            "}\n",
        );
        fs::write(ext_dir.join("plugin.nom"), valid_manifest).expect("write manifest");
        fs::write(
            ext_dir.join("ui").join("entry.js"),
            b"export const rev = 1;\n",
        )
        .expect("write entry v1");

        let sibling_dir = vault_dir
            .join(".stratomicon")
            .join("plugins")
            .join("sibling-ext");
        fs::create_dir_all(sibling_dir.join("ui")).expect("create sibling-ext ui");
        fs::write(
            sibling_dir.join("plugin.nom"),
            concat!(
                "NOM 1.0.0\n\n",
                "plugin 9hTtPrLd02 2026-12-30T00:00:00Z {\n",
                "    plugin_spec 0.5.0\n",
                "    id sibling-ext\n",
                "    name \"Sibling HTTP ext\"\n",
                "    version 0.1.0\n",
                "    origin external\n",
                "    ui ui-main 2026-12-30T00:00:00Z {\n",
                "        entry \"ui/entry.js\"\n",
                "    }\n",
                "}\n",
            ),
        )
        .expect("write sibling manifest");
        fs::write(
            sibling_dir.join("ui").join("entry.js"),
            b"export const sibling = true;\n",
        )
        .expect("write sibling entry");

        let dev_dir = workspace.join("dev-live");
        fs::create_dir_all(dev_dir.join("ui")).expect("create dev-live ui");
        fs::write(
            dev_dir.join("plugin.nom"),
            concat!(
                "NOM 1.0.0\n\n",
                "plugin 9hTtPrLd03 2026-12-30T00:00:00Z {\n",
                "    plugin_spec 0.5.0\n",
                "    id dev-live\n",
                "    name \"Dev live ext\"\n",
                "    version 0.1.0\n",
                "    origin external\n",
                "    ui ui-main 2026-12-30T00:00:00Z {\n",
                "        entry \"ui/entry.js\"\n",
                "    }\n",
                "}\n",
            ),
        )
        .expect("write dev-live manifest");
        fs::write(
            dev_dir.join("ui").join("entry.js"),
            b"export const devRev = 1;\n",
        )
        .expect("write dev-live entry");

        let state = ServerState::new(RuntimeMode::LocalVault);
        state
            .configure_core_plugins_dir(&core_plugins_dir())
            .expect("load core plugins");
        let _ = state
            .core()
            .configure_dev_plugin_dirs(std::slice::from_ref(&dev_dir), false)
            .expect("configure dev plugin");
        let _ = state
            .open_vault(Some(vault_dir.to_str().expect("utf8 vault")), false)
            .expect("open vault");
        let _ = state
            .core()
            .set_allow_external_plugins(true)
            .expect("enable external plugins");
        let router = build_router(state);

        let (initial_asset_status, _, initial_asset_body) = send_raw(
            &router,
            Method::GET,
            "/api/plugins/live-ext/assets/ui/entry.js",
            &[("host", "127.0.0.1:3847")],
        )
        .await;
        assert_eq!(initial_asset_status, StatusCode::OK);
        assert_eq!(initial_asset_body, b"export const rev = 1;\n");

        let (list_status, list_body) = send_json(
            &router,
            Method::GET,
            "/api/plugins",
            None,
            &[("host", "127.0.0.1:3847")],
        )
        .await;
        assert_eq!(list_status, StatusCode::OK);
        let sha_v1 = list_body
            .as_array()
            .and_then(|items| items.iter().find(|item| item["id"] == json!("live-ext")))
            .and_then(|item| item["packageSha256"].as_str())
            .expect("initial live-ext packageSha256")
            .to_owned();

        // Update JS asset on disk and invoke POST /api/plugins/reload with {}.
        fs::write(
            ext_dir.join("ui").join("entry.js"),
            b"export const rev = 2;\n",
        )
        .expect("write entry v2");
        let (reload_status, reload_body) = send_json(
            &router,
            Method::POST,
            "/api/plugins/reload",
            Some(json!({})),
            &[("host", "127.0.0.1:3847")],
        )
        .await;
        assert_eq!(reload_status, StatusCode::OK);
        let reloaded_item = reload_body
            .as_array()
            .and_then(|items| items.iter().find(|item| item["id"] == json!("live-ext")))
            .expect("live-ext in reload response");
        assert_eq!(reloaded_item["devMode"], json!(false));
        assert_eq!(reloaded_item["devTrustActive"], json!(false));
        let sha_v2 = reloaded_item["packageSha256"]
            .as_str()
            .expect("reloaded sha256")
            .to_owned();
        assert_ne!(sha_v2, sha_v1);

        let (v2_asset_status, _, v2_asset_body) = send_raw(
            &router,
            Method::GET,
            "/api/plugins/live-ext/assets/ui/entry.js",
            &[("host", "127.0.0.1:3847")],
        )
        .await;
        assert_eq!(v2_asset_status, StatusCode::OK);
        assert_eq!(v2_asset_body, b"export const rev = 2;\n");

        // Corrupt vault plugin.nom -> resilient POST /api/plugins/reload succeeds, keeps valid
        // sibling active, and reports the failed candidate on GET /api/runtime/status.
        fs::write(ext_dir.join("plugin.nom"), "NOM 1.0.0\nbroken {")
            .expect("write broken vault manifest");
        let (resilient_reload_status, resilient_reload_body) = send_json(
            &router,
            Method::POST,
            "/api/plugins/reload",
            Some(json!({})),
            &[("host", "127.0.0.1:3847")],
        )
        .await;
        assert_eq!(resilient_reload_status, StatusCode::OK);
        let reloaded_items = resilient_reload_body
            .as_array()
            .expect("reload response must be array");
        assert!(
            reloaded_items
                .iter()
                .any(|item| item["id"] == json!("sibling-ext") && item["active"] == json!(true)),
            "valid vault sibling must stay active when another vault plugin breaks"
        );
        assert!(
            !reloaded_items
                .iter()
                .any(|item| item["id"] == json!("live-ext")),
            "broken vault plugin must be skipped on resilient reload"
        );
        let (runtime_status, runtime_body) = send_json(
            &router,
            Method::GET,
            "/api/runtime/status",
            None,
            &[("host", "127.0.0.1:3847")],
        )
        .await;
        assert_eq!(runtime_status, StatusCode::OK);
        let ext_errors = runtime_body["externalPluginErrors"]
            .as_array()
            .expect("runtime status must include externalPluginErrors array");
        assert_eq!(ext_errors.len(), 1);
        assert_eq!(ext_errors[0]["candidateName"], json!("live-ext"));

        // Corrupt explicit --dev-plugin manifest -> atomic fail-closed 400 preserving dev-live state.
        fs::write(dev_dir.join("plugin.nom"), "NOM 1.0.0\nbroken {")
            .expect("write broken dev manifest");
        let (bad_reload_status, _) = send_json(
            &router,
            Method::POST,
            "/api/plugins/reload",
            Some(json!({})),
            &[("host", "127.0.0.1:3847")],
        )
        .await;
        assert_eq!(bad_reload_status, StatusCode::BAD_REQUEST);

        let (preserved_status, _, preserved_body) = send_raw(
            &router,
            Method::GET,
            "/api/plugins/dev-live/assets/ui/entry.js",
            &[("host", "127.0.0.1:3847")],
        )
        .await;
        assert_eq!(preserved_status, StatusCode::OK);
        assert_eq!(preserved_body, b"export const devRev = 1;\n");

        let _ = fs::remove_dir_all(&workspace);
    }

    #[tokio::test]
    async fn raw_vault_video_streams_over_32_mib_and_honors_last_modified_if_range_206() {
        use std::io::{Seek, SeekFrom, Write};
        use std::time::Duration;

        use stratomicon_core::MAX_VAULT_BINARY_BYTES;

        let workspace = unique_temp_dir("large-video-stream");
        let vault_dir = workspace.join("vault");
        fs::create_dir_all(&vault_dir).expect("create temp vault dir");

        // Create a 33 MiB sparse video (> 32 MiB MAX_VAULT_BINARY_BYTES) with distinct head/tail bytes.
        let large_size: u64 = u64::try_from(MAX_VAULT_BINARY_BYTES).expect("fits") + 1024 * 1024;
        let video_path = vault_dir.join("movie.mp4");
        {
            let mut file = fs::File::create(&video_path).expect("create sparse mp4");
            file.set_len(large_size).expect("set sparse length");
            file.seek(SeekFrom::Start(0)).expect("seek head");
            file.write_all(b"\x00\x00\x00\x18ftypmp42HEAD")
                .expect("write head");
            file.seek(SeekFrom::Start(large_size - 8))
                .expect("seek tail");
            file.write_all(b"TAILEND!").expect("write tail");
            let aged_mtime = SystemTime::now() - Duration::from_secs(10);
            file.set_modified(aged_mtime)
                .expect("age video mtime >= 1s");
        }

        let state = ServerState::new(RuntimeMode::LocalVault);
        state
            .configure_settings_path(&workspace.join(LOCAL_SETTINGS_FILE_NAME))
            .expect("configure settings");
        state
            .open_vault(Some(vault_dir.to_str().expect("utf8")), false)
            .expect("open vault");
        let router = build_router(state);

        // 1. HEAD exposes Last-Modified IMF-fixdate, exact Content-Length > 32 MiB, and video/mp4 MIME.
        let (head_status, head_headers, head_body) = send_raw(
            &router,
            Method::HEAD,
            "/api/files/raw/movie.mp4",
            &[("host", "127.0.0.1:3847")],
        )
        .await;
        assert_eq!(head_status, StatusCode::OK);
        assert_eq!(head_body.as_slice(), b"");
        assert_eq!(
            head_headers
                .get(header::CONTENT_TYPE)
                .and_then(|value| value.to_str().ok()),
            Some("video/mp4")
        );
        assert_eq!(
            head_headers
                .get(header::CONTENT_LENGTH)
                .and_then(|value| value.to_str().ok()),
            Some(large_size.to_string().as_str())
        );
        let last_modified = head_headers
            .get(header::LAST_MODIFIED)
            .and_then(|value| value.to_str().ok())
            .expect("HEAD /api/files/raw/* must emit Last-Modified")
            .to_owned();
        assert!(
            last_modified.ends_with(" GMT"),
            "Last-Modified must be RFC 9110 IMF-fixdate: `{last_modified}`"
        );

        // 2. Ranged seek with matching aged HTTP-date If-Range returns 206 Partial Content!
        let tail_start = large_size - 8;
        let tail_end = large_size - 1;
        let range_value = format!("bytes={tail_start}-{tail_end}");
        let (seek_status, seek_headers, seek_body) = send_raw(
            &router,
            Method::GET,
            "/api/files/raw/movie.mp4",
            &[
                ("host", "127.0.0.1:3847"),
                ("if-range", last_modified.as_str()),
                ("range", range_value.as_str()),
            ],
        )
        .await;
        assert_eq!(seek_status, StatusCode::PARTIAL_CONTENT);
        assert_eq!(seek_body.as_slice(), b"TAILEND!");
        assert_eq!(
            seek_headers
                .get(header::CONTENT_RANGE)
                .and_then(|value| value.to_str().ok()),
            Some(format!("bytes {tail_start}-{tail_end}/{large_size}").as_str())
        );
        assert_eq!(
            seek_headers
                .get(header::LAST_MODIFIED)
                .and_then(|value| value.to_str().ok()),
            Some(last_modified.as_str())
        );

        // 3. Unranged GET /api/files/raw/movie.mp4 streams > 32 MiB as 200 OK without hitting 413!
        let full_request = Request::builder()
            .method(Method::GET)
            .uri("/api/files/raw/movie.mp4")
            .header(header::HOST, "127.0.0.1:3847")
            .body(Body::empty())
            .expect("build full streaming request");
        let full_response = router
            .clone()
            .oneshot(full_request)
            .await
            .expect("streaming response");
        assert_eq!(full_response.status(), StatusCode::OK);
        assert_eq!(
            full_response
                .headers()
                .get(header::CONTENT_LENGTH)
                .and_then(|value| value.to_str().ok()),
            Some(large_size.to_string().as_str())
        );
        assert_eq!(
            full_response
                .headers()
                .get(header::LAST_MODIFIED)
                .and_then(|value| value.to_str().ok()),
            Some(last_modified.as_str())
        );
        let mut body_stream = full_response.into_body();
        let mut streamed_total: u64 = 0;
        let mut first_16 = Vec::new();
        let mut trailing_8 = Vec::new();
        while let Some(frame_result) = body_stream.frame().await {
            let frame = frame_result.expect("stream frame must not fail");
            if let Ok(chunk) = frame.into_data() {
                if first_16.len() < 16 {
                    let take = (16 - first_16.len()).min(chunk.len());
                    first_16.extend_from_slice(&chunk[..take]);
                }
                if chunk.len() >= 8 {
                    trailing_8.clear();
                    trailing_8.extend_from_slice(&chunk[chunk.len() - 8..]);
                } else {
                    trailing_8.extend_from_slice(&chunk);
                    if trailing_8.len() > 8 {
                        let excess = trailing_8.len() - 8;
                        trailing_8.drain(..excess);
                    }
                }
                streamed_total =
                    streamed_total.saturating_add(u64::try_from(chunk.len()).unwrap_or(0));
            }
        }
        assert_eq!(streamed_total, large_size);
        assert_eq!(first_16.as_slice(), b"\x00\x00\x00\x18ftypmp42HEAD");
        assert_eq!(trailing_8.as_slice(), b"TAILEND!");

        // 4. Freshly modified file (age < 1s) fails RFC 9110 >=1s If-Range guard and returns 200 OK.
        let fresh_path = vault_dir.join("fresh.bin");
        fs::write(&fresh_path, b"0123456789abcdef").expect("write fresh file");
        let (fresh_head_status, fresh_head_headers, _) = send_raw(
            &router,
            Method::HEAD,
            "/api/files/raw/fresh.bin",
            &[("host", "127.0.0.1:3847")],
        )
        .await;
        assert_eq!(fresh_head_status, StatusCode::OK);
        let fresh_lm = fresh_head_headers
            .get(header::LAST_MODIFIED)
            .and_then(|value| value.to_str().ok())
            .expect("fresh Last-Modified")
            .to_owned();
        let (fresh_status, _, fresh_body) = send_raw(
            &router,
            Method::GET,
            "/api/files/raw/fresh.bin",
            &[
                ("host", "127.0.0.1:3847"),
                ("if-range", fresh_lm.as_str()),
                ("range", "bytes=0-3"),
            ],
        )
        .await;
        assert_eq!(fresh_status, StatusCode::OK);
        assert_eq!(fresh_body.as_slice(), b"0123456789abcdef");

        let _ = fs::remove_dir_all(&workspace);
    }

    #[tokio::test]
    async fn server_http_and_mcp_emit_sanitized_diagnostic_logs_with_zero_secret_leakage() {
        use stratomicon_protocol::{SettingsScopeDto, SettingsSetRequestDto};
        use stratomicon_server::{
            handle_mcp_value, run_stdio_loop, McpOutcome, MAX_MCP_MESSAGE_BYTES,
            MAX_SSE_CONNECTIONS, MCP_PROTOCOL_VERSION,
        };
        use tokio::io::BufReader;

        let secret_token = "ultra-secret-bearer-token-99887766";
        let wrong_token = "attacker-wrong-token-11223344";
        let state = ServerState::new(RuntimeMode::LocalVault)
            .with_auth_token(Some(secret_token.to_owned()));
        let logging_scope = SettingsScopeDto {
            kind: "global".to_owned(),
            name: "logging".to_owned(),
        };
        let _ = state
            .core()
            .settings_set(SettingsSetRequestDto {
                bucket: "device".to_owned(),
                expected_vault_epoch: None,
                key: "enabled".to_owned(),
                scope: logging_scope.clone(),
                value: Value::Bool(true),
            })
            .expect("enable logging");
        let _ = state
            .core()
            .settings_set(SettingsSetRequestDto {
                bucket: "device".to_owned(),
                expected_vault_epoch: None,
                key: "level".to_owned(),
                scope: logging_scope,
                value: Value::String("debug".to_owned()),
            })
            .expect("set debug log level");

        let router = build_router(state.clone());

        // 1. 421 host denied.
        let (host_status, _) = send_json(
            &router,
            Method::GET,
            "/health",
            None,
            &[("host", "evil.example.com:3847")],
        )
        .await;
        assert_eq!(host_status, StatusCode::MISDIRECTED_REQUEST);

        // 2. 403 origin denied.
        let (origin_status, _) = send_json(
            &router,
            Method::GET,
            "/health",
            None,
            &[
                ("host", "127.0.0.1:3847"),
                ("origin", "https://evil.example.com"),
            ],
        )
        .await;
        assert_eq!(origin_status, StatusCode::FORBIDDEN);

        // 3. 401 auth denied (both missing and wrong bearer token).
        let (auth_status, _) = send_json(
            &router,
            Method::GET,
            "/api/runtime/status",
            None,
            &[
                ("host", "127.0.0.1:3847"),
                ("authorization", &format!("Bearer {wrong_token}")),
            ],
        )
        .await;
        assert_eq!(auth_status, StatusCode::UNAUTHORIZED);

        // 4. 5xx server error (501 external open unsupported on a resolved file? Use /api/events 503 cap!).
        let mut active_streams = Vec::with_capacity(MAX_SSE_CONNECTIONS);
        for _ in 0..MAX_SSE_CONNECTIONS {
            let sse_req = Request::builder()
                .method(Method::GET)
                .uri("/api/events")
                .header(header::HOST, "127.0.0.1:3847")
                .header(header::AUTHORIZATION, format!("Bearer {secret_token}"))
                .body(Body::empty())
                .expect("build sse req");
            let resp = router.clone().oneshot(sse_req).await.expect("sse resp");
            assert_eq!(resp.status(), StatusCode::OK);
            active_streams.push(resp);
        }
        let (cap_status, _) = send_json(
            &router,
            Method::GET,
            "/api/events",
            None,
            &[
                ("host", "127.0.0.1:3847"),
                ("authorization", &format!("Bearer {secret_token}")),
            ],
        )
        .await;
        assert_eq!(cap_status, StatusCode::SERVICE_UNAVAILABLE);
        drop(active_streams);

        // 5. MCP HTTP rejected header (415 unsupported media type) + stdio oversized frame.
        let (mcp_415_status, _, _) = send_raw(
            &router,
            Method::POST,
            "/mcp",
            &[
                ("host", "127.0.0.1:3847"),
                ("authorization", &format!("Bearer {secret_token}")),
                ("content-type", "text/plain"),
            ],
        )
        .await;
        assert_eq!(mcp_415_status, StatusCode::UNSUPPORTED_MEDIA_TYPE);

        let mut oversized_stdio = vec![b'z'; MAX_MCP_MESSAGE_BYTES + 16];
        oversized_stdio.push(b'\n');
        let mut stdio_out = Vec::new();
        run_stdio_loop(
            &state,
            BufReader::new(oversized_stdio.as_slice()),
            &mut stdio_out,
        )
        .await
        .expect("stdio oversized frame handled");

        // 6. MCP tool calls: unknown tool, failed tool (isError: true), and successful tool (Debug).
        let mcp_meta = json!({
            "io.modelcontextprotocol/protocolVersion": MCP_PROTOCOL_VERSION,
            "io.modelcontextprotocol/clientCapabilities": {},
            "io.modelcontextprotocol/clientInfo": { "name": "log-test", "version": "1.0.0" }
        });
        let unknown_outcome = handle_mcp_value(
            &state,
            json!({
                "jsonrpc": "2.0",
                "id": 1,
                "method": "tools/call",
                "params": { "name": "nonexistent_tool", "arguments": {}, "_meta": &mcp_meta }
            }),
        );
        assert!(matches!(unknown_outcome, McpOutcome::Response { .. }));

        let failed_outcome = handle_mcp_value(
            &state,
            json!({
                "jsonrpc": "2.0",
                "id": 2,
                "method": "tools/call",
                "params": {
                    "name": "get_entity",
                    "arguments": { "entityId": "secret-arg-value-xyz" },
                    "_meta": &mcp_meta
                }
            }),
        );
        assert!(matches!(failed_outcome, McpOutcome::Response { .. }));

        let ok_outcome = handle_mcp_value(
            &state,
            json!({
                "jsonrpc": "2.0",
                "id": 3,
                "method": "tools/call",
                "params": {
                    "name": "get_runtime_status",
                    "arguments": {},
                    "_meta": &mcp_meta
                }
            }),
        );
        assert!(matches!(ok_outcome, McpOutcome::Response { .. }));

        let expected_events = [
            "server.http.host_denied",
            "server.http.origin_denied",
            "server.http.auth_denied",
            "server.sse.limit_exceeded",
            "server.http.server_error",
            "mcp.request.rejected",
            "mcp.tool.not_found",
            "mcp.tool.failed",
            "mcp.tool.called",
        ];
        let logs = tokio::time::timeout(std::time::Duration::from_secs(1), async {
            loop {
                let snapshot = state.core().get_logs().expect("read diagnostic logs");
                if expected_events.iter().all(|expected_event| {
                    snapshot
                        .lines
                        .iter()
                        .any(|line| line.event.as_deref() == Some(*expected_event))
                }) {
                    return snapshot;
                }
                tokio::time::sleep(std::time::Duration::from_millis(5)).await;
            }
        })
        .await
        .unwrap_or_else(|_| state.core().get_logs().expect("read final diagnostic logs"));
        for expected_event in expected_events {
            assert!(
                logs.lines
                    .iter()
                    .any(|line| line.event.as_deref() == Some(expected_event)),
                "expected diagnostic event `{expected_event}` in logs: {:?}",
                logs.lines
                    .iter()
                    .map(|line| (
                        line.level,
                        line.source_label.as_deref(),
                        line.event.as_deref()
                    ))
                    .collect::<Vec<_>>()
            );
        }
        assert!(
            logs.lines.iter().any(|line| {
                line.event.as_deref() == Some("mcp.tool.failed")
                    && line.level == Some("warn")
                    && line.fields.get("tool").map(String::as_str) == Some("get_entity")
                    && line.fields.contains_key("error_code")
                    && line.fields.contains_key("duration_ms")
            }),
            "mcp.tool.failed must record tool, error_code, and duration_ms"
        );
        assert!(
            logs.lines.iter().any(|line| {
                line.event.as_deref() == Some("mcp.tool.called")
                    && line.level == Some("debug")
                    && line.fields.get("tool").map(String::as_str) == Some("get_runtime_status")
            }),
            "mcp.tool.called must log at debug with tool name"
        );
        for line in &logs.lines {
            assert!(
                !line.text.contains(secret_token)
                    && !line.text.contains(wrong_token)
                    && !line.text.contains("secret-arg-value-xyz"),
                "diagnostic logs must never leak bearer tokens or raw tool arguments: {}",
                line.text
            );
        }
    }

    #[tokio::test]
    async fn http_api_embedded_mode_blocks_plugin_policy_mutations_while_standalone_allows() {
        let workspace = unique_temp_dir("embedded-plugin-policy");
        let vault_directory = workspace.join("vault");
        let settings_path = workspace.join(LOCAL_SETTINGS_FILE_NAME);
        let plugin_directory = vault_directory
            .join(".stratomicon")
            .join("plugins")
            .join("ext-policy");
        fs::create_dir_all(&plugin_directory).expect("create external plugin dir");
        fs::write(
            plugin_directory.join("plugin.nom"),
            concat!(
                "NOM 1.0.0\n\n",
                "plugin 7eXtPoLi01 2026-12-30T00:00:00Z {\n",
                "    plugin_spec 0.5.0\n",
                "    id ext-policy\n",
                "    name \"External Policy\"\n",
                "    version 0.1.0\n",
                "    origin external\n",
                "    permissions system_fs:read wasm:execute\n",
                "    wasm wasm-main 2026-12-30T00:00:00Z {\n",
                "        path \"mod.wasm\"\n",
                "        mode optional\n",
                "        commands ping\n",
                "    }\n",
                "}\n",
            ),
        )
        .expect("write external plugin.nom");
        fs::write(plugin_directory.join("mod.wasm"), b"\0asm\x01\0\0\0").expect("write wasm");

        let shared_core = Arc::new(Mutex::new(CoreApi::new(RuntimeMode::LocalVault)));
        {
            let mut core = shared_core.lock().expect("lock core");
            core.configure_settings_path(&settings_path)
                .expect("settings path");
            core.open_vault(vault_directory.to_str().expect("utf8 vault"), false)
                .expect("open vault");
            let logging_scope = SettingsScope::global("logging").expect("logging scope");
            let _ = core
                .settings_set(
                    &logging_scope,
                    "enabled",
                    SettingsValue::Bool(true),
                    SettingsWriteOptions::new(SettingsBucket::Device),
                )
                .expect("enable logging");
            let _ = core
                .settings_set(
                    &logging_scope,
                    "level",
                    SettingsValue::String("warn".to_owned()),
                    SettingsWriteOptions::new(SettingsBucket::Device),
                )
                .expect("set warn log level");
        }

        let embedded_state = ServerState::from_shared_core_with_mode(
            Arc::clone(&shared_core),
            ServerHostMode::Embedded,
        );
        let embedded_router = build_router(embedded_state.clone());

        let policy_routes = [
            ("/api/plugins/external-allowed", json!({ "allowed": true })),
            ("/api/plugins/wasm-enabled", json!({ "enabled": true })),
            (
                "/api/plugins/host-permissions",
                json!({ "pluginId": "ext-policy", "permissions": ["system_fs:read"] }),
            ),
            (
                "/api/plugins/wasm-approval",
                json!({ "pluginId": "ext-policy", "approved": true }),
            ),
        ];

        for (route, payload) in &policy_routes {
            let (status, body) = send_json(
                &embedded_router,
                Method::POST,
                route,
                Some(payload.clone()),
                &[],
            )
            .await;
            assert_eq!(
                status,
                StatusCode::CONFLICT,
                "embedded mode must reject `{route}` with 409 Conflict"
            );
            assert_eq!(
                body["code"],
                json!("plugin_policy_locked_by_app"),
                "embedded mode must return plugin_policy_locked_by_app for `{route}`"
            );
        }

        let logged_warnings = tokio::time::timeout(std::time::Duration::from_secs(1), async {
            loop {
                let logs = embedded_state.core().get_logs().expect("read logs");
                let locked_routes: Vec<&str> = logs
                    .lines
                    .iter()
                    .filter(|entry| {
                        entry.event.as_deref() == Some("server.plugin_policy.locked_by_app")
                            && entry.level == Some("warn")
                    })
                    .filter_map(|entry| entry.fields.get("route").map(String::as_str))
                    .collect();
                if policy_routes
                    .iter()
                    .all(|(route, _)| locked_routes.contains(route))
                {
                    return true;
                }
                tokio::time::sleep(std::time::Duration::from_millis(5)).await;
            }
        })
        .await;
        assert!(
            logged_warnings.is_ok(),
            "embedded plugin policy rejections must emit warn server.plugin_policy.locked_by_app diagnostics"
        );

        let standalone_router = build_router(ServerState::from_shared_core_with_mode(
            Arc::clone(&shared_core),
            ServerHostMode::Standalone,
        ));
        for (route, payload) in &policy_routes {
            let (status, body) = send_json(
                &standalone_router,
                Method::POST,
                route,
                Some(payload.clone()),
                &[],
            )
            .await;
            assert_eq!(
                status,
                StatusCode::OK,
                "standalone mode must allow `{route}`, got {body}"
            );
        }

        let _ = fs::remove_dir_all(&workspace);
    }

    #[tokio::test]
    async fn static_frontend_head_and_if_none_match_use_metadata_weak_etag_for_root_and_fallback() {
        let frontend_dir = unique_temp_dir("static-head-304");
        fs::create_dir_all(frontend_dir.join("assets")).expect("create assets dir");
        let index_html = b"<!doctype html><main>Stratomicon</main>";
        let script_js = b"export const ready = true;\n";
        fs::write(frontend_dir.join("index.html"), index_html).expect("write index.html");
        fs::write(frontend_dir.join("assets/app.js"), script_js).expect("write app.js");

        let state =
            ServerState::new(RuntimeMode::LocalVault).with_frontend_dir(Some(frontend_dir.clone()));
        let router = build_router(state);

        for (uri, expected_mime, expected_body) in [
            ("/", "text/html; charset=utf-8", index_html.as_slice()),
            (
                "/assets/app.js",
                "text/javascript; charset=utf-8",
                script_js.as_slice(),
            ),
        ] {
            let (head_status, head_headers, head_body) =
                send_raw(&router, Method::HEAD, uri, &[("host", "127.0.0.1:3847")]).await;
            assert_eq!(head_status, StatusCode::OK, "HEAD {uri}");
            assert!(head_body.is_empty(), "HEAD {uri} must return empty body");
            assert_eq!(
                head_headers
                    .get(header::CONTENT_TYPE)
                    .and_then(|value| value.to_str().ok()),
                Some(expected_mime)
            );
            assert_eq!(
                head_headers
                    .get(header::CONTENT_LENGTH)
                    .and_then(|value| value.to_str().ok()),
                Some(expected_body.len().to_string().as_str())
            );
            assert!(
                head_headers.get("content-security-policy").is_none(),
                "static frontend route {uri} must not apply untrusted sandbox CSP"
            );
            let etag = head_headers
                .get(header::ETAG)
                .and_then(|value| value.to_str().ok())
                .expect("HEAD static asset must emit weak ETag")
                .to_owned();
            assert!(etag.starts_with("W/\""), "expected weak ETag, got `{etag}`");

            let (head_304_status, _, head_304_body) = send_raw(
                &router,
                Method::HEAD,
                uri,
                &[("host", "127.0.0.1:3847"), ("if-none-match", etag.as_str())],
            )
            .await;
            assert_eq!(head_304_status, StatusCode::NOT_MODIFIED);
            assert_eq!(head_304_body, b"");

            let (get_304_status, get_304_headers, get_304_body) = send_raw(
                &router,
                Method::GET,
                uri,
                &[("host", "127.0.0.1:3847"), ("if-none-match", etag.as_str())],
            )
            .await;
            assert_eq!(get_304_status, StatusCode::NOT_MODIFIED);
            assert_eq!(get_304_body, b"");
            assert_eq!(
                get_304_headers
                    .get(header::ETAG)
                    .and_then(|value| value.to_str().ok()),
                Some(etag.as_str())
            );

            let (get_status, get_headers, get_body) =
                send_raw(&router, Method::GET, uri, &[("host", "127.0.0.1:3847")]).await;
            assert_eq!(get_status, StatusCode::OK);
            assert_eq!(get_body.as_slice(), expected_body);
            assert_eq!(
                get_headers
                    .get(header::ETAG)
                    .and_then(|value| value.to_str().ok()),
                Some(etag.as_str()),
                "GET and HEAD must emit identical metadata-derived weak ETags for {uri}"
            );
        }

        let _ = fs::remove_dir_all(&frontend_dir);
    }

    #[test]
    fn blocked_core_mutex_does_not_stall_static_or_preflight_on_two_worker_runtime() {
        let frontend_dir = unique_temp_dir("two-worker-no-stall");
        fs::create_dir_all(&frontend_dir).expect("create frontend dir");
        fs::write(frontend_dir.join("index.html"), "<!doctype html>ok").expect("write index");

        let state = ServerState::new(RuntimeMode::LocalVault)
            .with_auth_token(Some("expected-token".to_owned()))
            .with_frontend_dir(Some(frontend_dir.clone()));
        {
            let mut core = state.core().lock_core().expect("lock core");
            let logging_scope = SettingsScope::global("logging").expect("logging scope");
            let _ = core
                .settings_set(
                    &logging_scope,
                    "enabled",
                    SettingsValue::Bool(true),
                    SettingsWriteOptions::new(SettingsBucket::Device),
                )
                .expect("enable logging");
            let _ = core
                .settings_set(
                    &logging_scope,
                    "level",
                    SettingsValue::String("warn".to_owned()),
                    SettingsWriteOptions::new(SettingsBucket::Device),
                )
                .expect("set warn log level");
        }

        let runtime = tokio::runtime::Builder::new_multi_thread()
            .worker_threads(2)
            .enable_all()
            .build()
            .expect("build 2-worker runtime");
        let router = build_router(state.clone());

        // Hold Mutex<CoreApi> across all denied + preflight + static requests so any synchronous
        // CoreApi logging on Tokio async worker threads would wedge the 2-worker pool immediately.
        let held_guard = state.core().lock_core().expect("hold core mutex");

        runtime.block_on(async {
            let denied_and_healthy = tokio::time::timeout(
                std::time::Duration::from_millis(500),
                async {
                    let host_denied = send_raw(
                        &router,
                        Method::GET,
                        "/api/runtime/status",
                        &[("host", "evil.example.com")],
                    );
                    let origin_denied = send_raw(
                        &router,
                        Method::GET,
                        "/api/runtime/status",
                        &[
                            ("host", "127.0.0.1:3847"),
                            ("origin", "https://attacker.example"),
                        ],
                    );
                    let auth_denied = send_raw(
                        &router,
                        Method::GET,
                        "/api/runtime/status",
                        &[
                            ("host", "127.0.0.1:3847"),
                            ("authorization", "Bearer wrong-token"),
                        ],
                    );
                    let mcp_denied = send_raw(
                        &router,
                        Method::POST,
                        "/mcp",
                        &[
                            ("host", "127.0.0.1:3847"),
                            ("authorization", "Bearer expected-token"),
                            ("content-type", "text/plain"),
                        ],
                    );
                    let preflight = send_raw(
                        &router,
                        Method::OPTIONS,
                        "/api/runtime/status",
                        &[
                            ("host", "127.0.0.1:3847"),
                            ("origin", "http://127.0.0.1:3847"),
                        ],
                    );
                    let static_root = send_raw(
                        &router,
                        Method::GET,
                        "/",
                        &[("host", "127.0.0.1:3847")],
                    );

                    let (
                        host_outcome,
                        origin_outcome,
                        auth_outcome,
                        mcp_outcome,
                        preflight_outcome,
                        static_outcome,
                    ) = tokio::join!(
                        host_denied,
                        origin_denied,
                        auth_denied,
                        mcp_denied,
                        preflight,
                        static_root
                    );
                    assert_eq!(host_outcome.0, StatusCode::MISDIRECTED_REQUEST);
                    assert_eq!(origin_outcome.0, StatusCode::FORBIDDEN);
                    assert_eq!(auth_outcome.0, StatusCode::UNAUTHORIZED);
                    assert_eq!(mcp_outcome.0, StatusCode::UNSUPPORTED_MEDIA_TYPE);
                    assert_eq!(preflight_outcome.0, StatusCode::NO_CONTENT);
                    assert_eq!(static_outcome.0, StatusCode::OK);
                    assert_eq!(static_outcome.2, b"<!doctype html>ok");
                },
            )
            .await;
            assert!(
                denied_and_healthy.is_ok(),
                "blocked CoreApi lock must never stall static or preflight endpoints on a 2-worker Tokio runtime"
            );
        });

        drop(held_guard);

        let delivered = runtime.block_on(async {
            tokio::time::timeout(std::time::Duration::from_secs(1), async {
                loop {
                    let logs = state.core().get_logs().expect("read logs");
                    let all_present = [
                        "server.http.host_denied",
                        "server.http.origin_denied",
                        "server.http.auth_denied",
                        "mcp.request.rejected",
                    ]
                    .iter()
                    .all(|expected| {
                        logs.lines
                            .iter()
                            .any(|line| line.event.as_deref() == Some(*expected))
                    });
                    if all_present {
                        return true;
                    }
                    tokio::time::sleep(std::time::Duration::from_millis(5)).await;
                }
            })
            .await
            .is_ok()
        });
        assert!(
            delivered,
            "offloaded async diagnostic logs must persist once CoreApi mutex is released"
        );

        let _ = fs::remove_dir_all(&frontend_dir);
    }

    #[tokio::test]
    async fn http_cache_api_routes_enforce_permissions_isolation_and_host_clear() {
        let workspace = unique_temp_dir("cache-api-http");
        let vault_dir = workspace.join("vault");
        let plugin_dir = vault_dir
            .join(".stratomicon")
            .join("plugins")
            .join("http-cache-ext");
        fs::create_dir_all(&plugin_dir).expect("create external plugin dir");
        fs::write(
            plugin_dir.join("plugin.nom"),
            concat!(
                "NOM 1.0.0\n\n",
                "plugin 7hTtPcAc01 2026-12-31T00:00:00Z {\n",
                "    plugin_spec 0.5.0\n",
                "    id http-cache-ext\n",
                "    name \"HTTP cache ext\"\n",
                "    version 0.1.0\n",
                "    origin external\n",
                "    permissions cache:read cache:write\n",
                "}\n",
            ),
        )
        .expect("write plugin manifest");

        let state = ServerState::new(RuntimeMode::LocalVault);
        state
            .core()
            .configure_local_data_dir(&workspace.join("app-data"))
            .expect("configure local data");
        state
            .core()
            .configure_core_plugins_dir(&core_plugins_dir())
            .expect("configure core plugins");
        let _ = state
            .core()
            .set_allow_external_plugins(true)
            .expect("enable external plugins");
        let _ = state
            .core()
            .open_vault(vault_dir.to_str().expect("utf8 vault"), false)
            .expect("open vault");

        let router = build_router(state);
        let host = [("host", "127.0.0.1:3847")];

        let (put_status, put_body) = send_json(
            &router,
            Method::POST,
            "/api/plugins/cache/put",
            Some(json!({
                "pluginId": "http-cache-ext",
                "scope": "persistent",
                "key": "page:01",
                "contentType": "text/plain",
                "dataBase64": "aGVsbG8="
            })),
            &host,
        )
        .await;
        assert_eq!(put_status, StatusCode::OK, "put response: {put_body}");
        assert_eq!(put_body["key"], "page:01");
        assert_eq!(put_body["sizeBytes"], 5);

        let (get_status, get_body) = send_json(
            &router,
            Method::POST,
            "/api/plugins/cache/get",
            Some(json!({
                "pluginId": "http-cache-ext",
                "scope": "persistent",
                "key": "page:01"
            })),
            &host,
        )
        .await;
        assert_eq!(get_status, StatusCode::OK);
        assert_eq!(get_body["entry"]["dataBase64"], "aGVsbG8=");

        let (list_status, list_body) = send_json(
            &router,
            Method::POST,
            "/api/plugins/cache/list",
            Some(json!({
                "pluginId": "http-cache-ext",
                "scope": "persistent",
                "prefix": "page:"
            })),
            &host,
        )
        .await;
        assert_eq!(list_status, StatusCode::OK);
        assert_eq!(list_body["entries"].as_array().map(Vec::len), Some(1));

        let (denied_status, denied_body) = send_json(
            &router,
            Method::POST,
            "/api/plugins/cache/get",
            Some(json!({
                "pluginId": "app-docs",
                "scope": "persistent",
                "key": "page:01"
            })),
            &host,
        )
        .await;
        assert_eq!(denied_status, StatusCode::FORBIDDEN);
        assert_eq!(denied_body["code"], "plugin_permission_denied");

        let (stats_status, stats_body) =
            send_json(&router, Method::GET, "/api/cache/stats", None, &host).await;
        assert_eq!(stats_status, StatusCode::OK);
        assert_eq!(stats_body["vaultPersistentEntries"], 1);

        let (clear_status, clear_body) = send_json(
            &router,
            Method::POST,
            "/api/cache/clear",
            Some(json!({ "scope": "persistent", "vaultOnly": true })),
            &host,
        )
        .await;
        assert_eq!(clear_status, StatusCode::OK);
        assert_eq!(clear_body["removedEntries"], 1);

        let _ = fs::remove_dir_all(&workspace);
    }

    #[tokio::test]
    async fn http_cache_api_enforces_embedded_clear_lock_and_cache_body_size_cap() {
        let workspace = unique_temp_dir("cache-api-embedded-hardening");
        let vault_dir = workspace.join("vault");
        let plugin_dir = vault_dir
            .join(".stratomicon")
            .join("plugins")
            .join("http-cache-cap");
        fs::create_dir_all(&plugin_dir).expect("create external plugin dir");
        fs::write(
            plugin_dir.join("plugin.nom"),
            concat!(
                "NOM 1.0.0\n\n",
                "plugin 7hTtPcAp01 2026-12-31T00:00:00Z {\n",
                "    plugin_spec 0.5.0\n",
                "    id http-cache-cap\n",
                "    name \"HTTP cache cap\"\n",
                "    version 0.1.0\n",
                "    origin external\n",
                "    permissions cache:read cache:write\n",
                "}\n",
            ),
        )
        .expect("write plugin manifest");

        let shared_core = Arc::new(Mutex::new(CoreApi::new(RuntimeMode::LocalVault)));
        let state = ServerState::from_shared_core(shared_core);
        state
            .core()
            .configure_local_data_dir(&workspace.join("app-data"))
            .expect("configure local data");
        state
            .core()
            .configure_core_plugins_dir(&core_plugins_dir())
            .expect("configure core plugins");
        let _ = state
            .core()
            .set_allow_external_plugins(true)
            .expect("enable external plugins");
        let _ = state
            .core()
            .open_vault(vault_dir.to_str().expect("utf8 vault"), false)
            .expect("open vault");

        let router = build_router(state);
        let host = [("host", "127.0.0.1:3847")];

        let (seed_status, _) = send_json(
            &router,
            Method::POST,
            "/api/plugins/cache/put",
            Some(json!({
                "pluginId": "http-cache-cap",
                "scope": "persistent",
                "key": "k1",
                "dataBase64": "aGVsbG8="
            })),
            &host,
        )
        .await;
        assert_eq!(seed_status, StatusCode::OK);

        // 1. Embedded mode rejects host-wide cache clears (vaultOnly: false or omitted) with 409.
        let (locked_explicit_status, locked_explicit_body) = send_json(
            &router,
            Method::POST,
            "/api/cache/clear",
            Some(json!({ "scope": "persistent", "vaultOnly": false })),
            &host,
        )
        .await;
        assert_eq!(locked_explicit_status, StatusCode::CONFLICT);
        assert_eq!(
            locked_explicit_body["code"],
            json!("vault_switch_locked_by_app")
        );

        let (locked_default_status, locked_default_body) = send_json(
            &router,
            Method::POST,
            "/api/cache/clear",
            Some(json!({ "scope": "all" })),
            &host,
        )
        .await;
        assert_eq!(locked_default_status, StatusCode::CONFLICT);
        assert_eq!(
            locked_default_body["code"],
            json!("vault_switch_locked_by_app")
        );

        let (still_present_status, still_present_body) = send_json(
            &router,
            Method::POST,
            "/api/plugins/cache/get",
            Some(json!({
                "pluginId": "http-cache-cap",
                "scope": "persistent",
                "key": "k1"
            })),
            &host,
        )
        .await;
        assert_eq!(still_present_status, StatusCode::OK);
        assert_eq!(still_present_body["entry"]["dataBase64"], json!("aGVsbG8="));

        // 2. Embedded mode allows vault-scoped clears (vaultOnly: true) with 200 OK.
        let (vault_clear_status, vault_clear_body) = send_json(
            &router,
            Method::POST,
            "/api/cache/clear",
            Some(json!({ "scope": "persistent", "vaultOnly": true })),
            &host,
        )
        .await;
        assert_eq!(vault_clear_status, StatusCode::OK);
        assert_eq!(vault_clear_body["removedEntries"], json!(1));

        // 3. POST /api/plugins/cache/put rejects >11 MiB JSON payloads with 413 payload_too_large.
        let oversized_base64 = "A".repeat(11 * 1024 * 1024 + 512 * 1024);
        let oversized_payload = format!(
            concat!(
                "{{\"pluginId\":\"http-cache-cap\",\"scope\":\"persistent\",",
                "\"key\":\"huge\",\"dataBase64\":\"{data}\"}}"
            ),
            data = oversized_base64
        );
        let oversized_request = Request::builder()
            .method(Method::POST)
            .uri("/api/plugins/cache/put")
            .header("host", "127.0.0.1:3847")
            .header(header::CONTENT_TYPE, "application/json")
            .body(Body::from(oversized_payload))
            .expect("build oversized cache put request");
        let oversized_response = router
            .clone()
            .oneshot(oversized_request)
            .await
            .expect("router oneshot for oversized cache put");
        assert_eq!(oversized_response.status(), StatusCode::PAYLOAD_TOO_LARGE);
        let oversized_bytes = oversized_response
            .into_body()
            .collect()
            .await
            .expect("collect 413 body")
            .to_bytes();
        let oversized_json: Value =
            serde_json::from_slice(&oversized_bytes).expect("parse 413 error json");
        assert_eq!(oversized_json["code"], json!("payload_too_large"));

        let _ = fs::remove_dir_all(&workspace);
    }

    #[tokio::test]
    async fn http_media_probe_endpoints_return_codec_reports_and_enforce_plugin_file_read() {
        let workspace = unique_temp_dir("media-probe");
        let vault_dir = workspace.join("vault");
        let settings_path = workspace.join("config").join(LOCAL_SETTINGS_FILE_NAME);
        fs::create_dir_all(&vault_dir).expect("create vault dir");

        let mut png_bytes = vec![
            0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A, 0, 0, 0, 13, b'I', b'H', b'D', b'R',
        ];
        png_bytes.extend_from_slice(&320_u32.to_be_bytes());
        png_bytes.extend_from_slice(&180_u32.to_be_bytes());
        png_bytes.extend_from_slice(&[8, 2, 0, 0, 0, 0, 0, 0, 0]);
        fs::write(vault_dir.join("banner.png"), &png_bytes).expect("write banner.png");

        let mut core = CoreApi::new(RuntimeMode::LocalVault);
        core.configure_settings_path(&settings_path)
            .expect("configure settings");
        core.configure_core_plugins_dir(&core_plugins_dir())
            .expect("configure core plugins");
        core.open_vault(vault_dir.to_str().expect("utf8 vault path"), true)
            .expect("open vault");

        let state = ServerState::from_shared_core(Arc::new(Mutex::new(core)));
        let router = build_router(state);
        let host = [("host", "127.0.0.1:3847")];

        let (host_status, host_body) = send_json(
            &router,
            Method::POST,
            "/api/files/probe-media",
            Some(json!({ "relativePath": "banner.png" })),
            &host,
        )
        .await;
        assert_eq!(host_status, StatusCode::OK);
        assert_eq!(host_body["container"], json!("png"));
        assert_eq!(host_body["mediaKind"], json!("image"));
        assert_eq!(host_body["image"]["width"], json!(320));
        assert_eq!(host_body["image"]["height"], json!(180));
        assert_eq!(host_body["image"]["hasAlpha"], json!(false));

        let (plugin_ok_status, plugin_ok_body) = send_json(
            &router,
            Method::POST,
            "/api/plugins/files/probe-media",
            Some(json!({ "pluginId": "app-media", "relativePath": "banner.png" })),
            &host,
        )
        .await;
        assert_eq!(plugin_ok_status, StatusCode::OK);
        assert_eq!(plugin_ok_body["container"], json!("png"));

        let (plugin_denied_status, plugin_denied_body) = send_json(
            &router,
            Method::POST,
            "/api/plugins/files/probe-media",
            Some(json!({ "pluginId": "app-log", "relativePath": "banner.png" })),
            &host,
        )
        .await;
        assert_eq!(plugin_denied_status, StatusCode::FORBIDDEN);
        assert_eq!(
            plugin_denied_body["code"],
            json!("plugin_permission_denied")
        );

        let _ = fs::remove_dir_all(&workspace);
    }
}
