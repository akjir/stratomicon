// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Integration tests for HTTP thumbnail delivery (`ETag`/`304`, metadata headers, strict errors,
//! vault exclusions, cache stats/clear) and Tier B file previews across HTTP and MCP `2026-07-28`.

#![forbid(unsafe_code)]

use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::{SystemTime, UNIX_EPOCH};

use axum::body::Body;
use axum::http::{header, Method, Request, StatusCode};
use http_body_util::BodyExt;
use serde_json::{json, Map as JsonMap, Value};
use stratomicon_core::{
    CoreError, OsThumbnailBackend, OsThumbnailOutcome, OsThumbnailRequest, RuntimeMode,
    SettingsBucket, SettingsScope, SettingsValue, SettingsWriteOptions, LOCAL_SETTINGS_FILE_NAME,
};
use stratomicon_library::crc32_ieee;
use stratomicon_server::{
    build_router, handle_mcp_value, McpOutcome, ServerState, MCP_PROTOCOL_VERSION,
};
use tower::ServiceExt;

static TEMP_DIR_SEQUENCE: AtomicU64 = AtomicU64::new(0);

struct TempDirGuard(PathBuf);

impl TempDirGuard {
    fn create(label: &str) -> Result<Self, std::io::Error> {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_or(0, |duration| duration.as_nanos());
        let sequence = TEMP_DIR_SEQUENCE.fetch_add(1, Ordering::Relaxed);
        let path = std::env::temp_dir().join(format!(
            "stratomicon-server-thumb-{label}-{}-{nanos}-{sequence}",
            std::process::id()
        ));
        fs::create_dir_all(&path)?;
        Ok(Self(path))
    }

    fn path(&self) -> &Path {
        &self.0
    }
}

impl Drop for TempDirGuard {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

enum FakeBackendBehavior {
    Fail,
    Unsupported,
    ValidPng(Vec<u8>),
}

struct FakeOsBackend {
    behavior: FakeBackendBehavior,
}

impl OsThumbnailBackend for FakeOsBackend {
    fn backend_name(&self) -> &'static str {
        "os:test:server"
    }

    fn generate_thumbnail(
        &self,
        request: &OsThumbnailRequest,
    ) -> Result<OsThumbnailOutcome, CoreError> {
        match &self.behavior {
            FakeBackendBehavior::Fail => Err(CoreError::ThumbnailOsBackendFailed {
                detail: "simulated os crash".into(),
            }),
            FakeBackendBehavior::Unsupported => Ok(OsThumbnailOutcome::Unsupported),
            FakeBackendBehavior::ValidPng(bytes) => {
                fs::write(&request.output_path, bytes)?;
                Ok(OsThumbnailOutcome::Generated {
                    provider_id: "os:test:server".to_owned(),
                    source_height: Some(300),
                    source_width: Some(400),
                })
            }
        }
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

fn minimal_valid_png_1x1() -> Vec<u8> {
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

fn minimal_animated_gif() -> Vec<u8> {
    let mut gif = Vec::new();
    gif.extend_from_slice(b"GIF89a");
    gif.extend_from_slice(&16_u16.to_le_bytes());
    gif.extend_from_slice(&12_u16.to_le_bytes());
    gif.extend_from_slice(&[0x00, 0x00, 0x00]);
    gif.extend_from_slice(&[0x2C, 0, 0, 0, 0, 8, 0, 8, 0, 0, 2, 0]);
    gif.extend_from_slice(&[0x2C, 0, 0, 0, 0, 8, 0, 8, 0, 0, 2, 0]);
    gif.push(0x3B);
    gif
}

async fn read_json_body(
    response: axum::response::Response,
) -> Result<Value, Box<dyn std::error::Error>> {
    let bytes = response.into_body().collect().await?.to_bytes();
    Ok(serde_json::from_slice(&bytes)?)
}

fn mcp_call_tool(state: &ServerState, tool_name: &str, arguments: Value) -> Result<Value, String> {
    let mut params = JsonMap::new();
    params.insert("name".to_owned(), json!(tool_name));
    params.insert("arguments".to_owned(), arguments);
    params.insert(
        "_meta".to_owned(),
        json!({
            "io.modelcontextprotocol/protocolVersion": MCP_PROTOCOL_VERSION,
            "io.modelcontextprotocol/clientCapabilities": {},
            "io.modelcontextprotocol/clientInfo": {
                "name": "thumb-test",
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
        McpOutcome::Response { payload, .. } => Ok(payload),
        McpOutcome::NoResponse => Err("missing MCP response".to_owned()),
    }
}

#[tokio::test]
async fn http_vault_thumbnails_support_etag_304_strict_errors_exclusions_and_cache_control(
) -> Result<(), Box<dyn std::error::Error>> {
    let vault_guard = TempDirGuard::create("vault")?;
    let cache_guard = TempDirGuard::create("cache")?;
    let vault_dir = vault_guard.path();
    fs::create_dir_all(vault_dir.join("media"))?;
    fs::create_dir_all(vault_dir.join("secret"))?;
    fs::write(vault_dir.join("media/anim.gif"), minimal_animated_gif())?;
    fs::write(
        vault_dir.join("media/notes.txt"),
        "hello preview\nline two\n",
    )?;
    fs::write(
        vault_dir.join("secret/private.png"),
        minimal_valid_png_1x1(),
    )?;

    let state = ServerState::new(RuntimeMode::LocalVault);
    {
        let mut core = state.core().lock_core()?;
        core.configure_settings_path(&cache_guard.path().join(LOCAL_SETTINGS_FILE_NAME))?;
        core.set_thumbnail_cache_dir(cache_guard.path().join("thumbs"));
        core.set_os_thumbnail_backend(Arc::new(FakeOsBackend {
            behavior: FakeBackendBehavior::ValidPng(minimal_valid_png_1x1()),
        }));
        core.open_vault(&vault_dir.to_string_lossy(), false)?;
        core.settings_set(
            &SettingsScope::global("core")?,
            "excluded_paths",
            SettingsValue::StringList(vec!["secret/".to_owned()]),
            SettingsWriteOptions::new(SettingsBucket::Device),
        )?;
    }

    let router = build_router(state.clone());

    // 1. GET raw thumbnail returns 200 OK, image/png, strong ETag, nosniff, and animation header.
    let first_response = router
        .clone()
        .oneshot(
            Request::builder()
                .method(Method::GET)
                .uri("/api/thumbnails/vault/md/media/anim.gif")
                .header(header::HOST, "127.0.0.1:3847")
                .body(Body::empty())?,
        )
        .await?;
    assert_eq!(first_response.status(), StatusCode::OK);
    assert_eq!(
        first_response
            .headers()
            .get(header::CONTENT_TYPE)
            .and_then(|value| value.to_str().ok()),
        Some("image/png")
    );
    assert_eq!(
        first_response
            .headers()
            .get("x-stratomicon-thumbnail-animated")
            .and_then(|value| value.to_str().ok()),
        Some("true")
    );
    let etag = first_response
        .headers()
        .get(header::ETAG)
        .and_then(|value| value.to_str().ok())
        .ok_or("missing ETag header")?
        .to_owned();

    // 2. Conditional GET with matching If-None-Match returns 304 Not Modified.
    let not_modified = router
        .clone()
        .oneshot(
            Request::builder()
                .method(Method::GET)
                .uri("/api/thumbnails/vault/md/media/anim.gif")
                .header(header::HOST, "127.0.0.1:3847")
                .header(header::IF_NONE_MATCH, &etag)
                .body(Body::empty())?,
        )
        .await?;
    assert_eq!(not_modified.status(), StatusCode::NOT_MODIFIED);

    // 3. Excluded path returns 403 path_excluded with zero existence oracle.
    let excluded = router
        .clone()
        .oneshot(
            Request::builder()
                .method(Method::GET)
                .uri("/api/thumbnails/vault/sm/secret/private.png")
                .header(header::HOST, "127.0.0.1:3847")
                .body(Body::empty())?,
        )
        .await?;
    assert_eq!(excluded.status(), StatusCode::FORBIDDEN);
    assert_eq!(read_json_body(excluded).await?["code"], "path_excluded");

    // 4. Invalid bucket returns 400 invalid_thumbnail_bucket.
    let bad_bucket = router
        .clone()
        .oneshot(
            Request::builder()
                .method(Method::GET)
                .uri("/api/thumbnails/vault/huge/media/anim.gif")
                .header(header::HOST, "127.0.0.1:3847")
                .body(Body::empty())?,
        )
        .await?;
    assert_eq!(bad_bucket.status(), StatusCode::BAD_REQUEST);
    assert_eq!(
        read_json_body(bad_bucket).await?["code"],
        "invalid_thumbnail_bucket"
    );

    // 5. Cache stats and clear endpoints operate on the disposable cache.
    let stats_response = router
        .clone()
        .oneshot(
            Request::builder()
                .method(Method::GET)
                .uri("/api/thumbnails/stats")
                .header(header::HOST, "127.0.0.1:3847")
                .body(Body::empty())?,
        )
        .await?;
    assert_eq!(stats_response.status(), StatusCode::OK);
    let stats_json = read_json_body(stats_response).await?;
    assert_eq!(stats_json["vaultEntries"], 1);

    let clear_response = router
        .clone()
        .oneshot(
            Request::builder()
                .method(Method::POST)
                .uri("/api/thumbnails/clear")
                .header(header::HOST, "127.0.0.1:3847")
                .header(header::CONTENT_TYPE, "application/json")
                .body(Body::from("{}"))?,
        )
        .await?;
    assert_eq!(clear_response.status(), StatusCode::OK);
    assert_eq!(read_json_body(clear_response).await?["removedEntries"], 1);

    // 6. Strict OS backend failure maps to 502 thumbnail_os_backend_failed without fallback.
    {
        let core = state.core().lock_core()?;
        core.set_os_thumbnail_backend(Arc::new(FakeOsBackend {
            behavior: FakeBackendBehavior::Fail,
        }));
    }
    let failed = router
        .clone()
        .oneshot(
            Request::builder()
                .method(Method::GET)
                .uri("/api/thumbnails/vault/md/media/anim.gif")
                .header(header::HOST, "127.0.0.1:3847")
                .body(Body::empty())?,
        )
        .await?;
    assert_eq!(failed.status(), StatusCode::BAD_GATEWAY);
    assert_eq!(
        failed
            .headers()
            .get("x-stratomicon-error-code")
            .and_then(|value| value.to_str().ok()),
        Some("thumbnail_os_backend_failed")
    );
    assert_eq!(
        read_json_body(failed).await?["code"],
        "thumbnail_os_backend_failed"
    );

    let failed_head = router
        .clone()
        .oneshot(
            Request::builder()
                .method(Method::HEAD)
                .uri("/api/thumbnails/vault/md/media/anim.gif")
                .header(header::HOST, "127.0.0.1:3847")
                .body(Body::empty())?,
        )
        .await?;
    assert_eq!(failed_head.status(), StatusCode::BAD_GATEWAY);
    assert_eq!(
        failed_head
            .headers()
            .get("x-stratomicon-error-code")
            .and_then(|value| value.to_str().ok()),
        Some("thumbnail_os_backend_failed")
    );
    assert_eq!(
        failed_head.into_body().collect().await?.to_bytes().as_ref(),
        b"",
        "HEAD thumbnail error responses must emit an empty body"
    );

    // 7. Unsupported MIME type maps to 422 on raw GET and clean status=unsupported on POST RPC.
    {
        let core = state.core().lock_core()?;
        core.set_os_thumbnail_backend(Arc::new(FakeOsBackend {
            behavior: FakeBackendBehavior::Unsupported,
        }));
    }
    let unsupported_raw = router
        .clone()
        .oneshot(
            Request::builder()
                .method(Method::GET)
                .uri("/api/thumbnails/vault/md/media/notes.txt")
                .header(header::HOST, "127.0.0.1:3847")
                .body(Body::empty())?,
        )
        .await?;
    assert_eq!(unsupported_raw.status(), StatusCode::UNPROCESSABLE_ENTITY);
    assert_eq!(
        unsupported_raw
            .headers()
            .get("x-stratomicon-error-code")
            .and_then(|value| value.to_str().ok()),
        Some("thumbnail_unsupported_type")
    );
    assert_eq!(
        unsupported_raw
            .headers()
            .get("x-stratomicon-thumbnail-animated")
            .and_then(|value| value.to_str().ok()),
        Some("false")
    );
    assert_eq!(
        read_json_body(unsupported_raw).await?["code"],
        "thumbnail_unsupported_type"
    );

    let unsupported_rpc = router
        .clone()
        .oneshot(
            Request::builder()
                .method(Method::POST)
                .uri("/api/thumbnails/vault")
                .header(header::HOST, "127.0.0.1:3847")
                .header(header::CONTENT_TYPE, "application/json")
                .body(Body::from(
                    r#"{"relativePath":"media/notes.txt","size":"md"}"#,
                ))?,
        )
        .await?;
    assert_eq!(unsupported_rpc.status(), StatusCode::OK);
    assert_eq!(
        read_json_body(unsupported_rpc).await?["status"],
        "unsupported"
    );

    // 8. HTTP POST /api/previews/vault and MCP get_file_preview return structured previews and honor exclusions.
    let preview_response = router
        .oneshot(
            Request::builder()
                .method(Method::POST)
                .uri("/api/previews/vault")
                .header(header::HOST, "127.0.0.1:3847")
                .header(header::CONTENT_TYPE, "application/json")
                .body(Body::from(r#"{"relativePath":"media/anim.gif"}"#))?,
        )
        .await?;
    assert_eq!(preview_response.status(), StatusCode::OK);
    let preview_json = read_json_body(preview_response).await?;
    assert_eq!(preview_json["kind"], "image");
    assert_eq!(preview_json["animated"], true);
    assert_eq!(preview_json["width"], 16);
    assert_eq!(preview_json["height"], 12);

    let mcp_ok = mcp_call_tool(
        &state,
        "get_file_preview",
        json!({ "relativePath": "media/notes.txt" }),
    )?;
    assert_eq!(mcp_ok["result"]["isError"], false);
    assert_eq!(mcp_ok["result"]["structuredContent"]["kind"], "text");

    let mcp_excluded = mcp_call_tool(
        &state,
        "get_file_preview",
        json!({ "relativePath": "secret/private.png" }),
    )?;
    assert_eq!(mcp_excluded["result"]["isError"], true);
    assert_eq!(
        mcp_excluded["result"]["structuredContent"]["code"],
        "path_excluded"
    );
    Ok(())
}

#[tokio::test]
async fn http_thumbnail_cors_preserves_error_code_and_all_thumbnail_expose_headers(
) -> Result<(), Box<dyn std::error::Error>> {
    let vault_guard = TempDirGuard::create("cors-vault")?;
    let cache_guard = TempDirGuard::create("cors-cache")?;
    let vault_dir = vault_guard.path();
    fs::create_dir_all(vault_dir.join("media"))?;
    fs::write(vault_dir.join("media/anim.gif"), minimal_animated_gif())?;
    fs::write(vault_dir.join("media/notes.txt"), "plain text")?;

    let state = ServerState::new(RuntimeMode::LocalVault);
    {
        let mut core = state.core().lock_core()?;
        core.configure_settings_path(&cache_guard.path().join(LOCAL_SETTINGS_FILE_NAME))?;
        core.set_thumbnail_cache_dir(cache_guard.path().join("thumbs"));
        core.set_os_thumbnail_backend(Arc::new(FakeOsBackend {
            behavior: FakeBackendBehavior::ValidPng(minimal_valid_png_1x1()),
        }));
        core.open_vault(&vault_dir.to_string_lossy(), false)?;
    }

    let router = build_router(state.clone());
    let origin = "http://localhost:5173";
    let required_exposed = [
        "X-Stratomicon-Error-Code",
        "X-Stratomicon-Thumbnail-Animated",
        "X-Stratomicon-Thumbnail-Width",
        "X-Stratomicon-Thumbnail-Height",
        "X-Stratomicon-Thumbnail-Source-Width",
        "X-Stratomicon-Thumbnail-Source-Height",
        "X-Stratomicon-Thumbnail-Provider",
        "X-Stratomicon-Thumbnail-Cache-Hit",
    ];

    // 1. 200 OK thumbnail response preserves full thumbnail expose header list under CORS origin.
    let ok_response = router
        .clone()
        .oneshot(
            Request::builder()
                .method(Method::GET)
                .uri("/api/thumbnails/vault/md/media/anim.gif")
                .header(header::HOST, "127.0.0.1:3847")
                .header(header::ORIGIN, origin)
                .body(Body::empty())?,
        )
        .await?;
    assert_eq!(ok_response.status(), StatusCode::OK);
    assert_eq!(
        ok_response
            .headers()
            .get(header::ACCESS_CONTROL_ALLOW_ORIGIN)
            .and_then(|value| value.to_str().ok()),
        Some(origin)
    );
    let ok_expose = ok_response
        .headers()
        .get(header::ACCESS_CONTROL_EXPOSE_HEADERS)
        .and_then(|value| value.to_str().ok())
        .ok_or("missing Access-Control-Expose-Headers on 200 thumbnail")?;
    for expected_header in required_exposed {
        assert!(
            ok_expose.contains(expected_header),
            "200 thumbnail Access-Control-Expose-Headers `{ok_expose}` missing `{expected_header}`"
        );
    }
    let etag = ok_response
        .headers()
        .get(header::ETAG)
        .and_then(|value| value.to_str().ok())
        .ok_or("missing ETag header")?
        .to_owned();

    // 2. 304 Not Modified preserves the thumbnail expose header list under CORS origin.
    let not_modified = router
        .clone()
        .oneshot(
            Request::builder()
                .method(Method::GET)
                .uri("/api/thumbnails/vault/md/media/anim.gif")
                .header(header::HOST, "127.0.0.1:3847")
                .header(header::ORIGIN, origin)
                .header(header::IF_NONE_MATCH, &etag)
                .body(Body::empty())?,
        )
        .await?;
    assert_eq!(not_modified.status(), StatusCode::NOT_MODIFIED);
    let not_modified_expose = not_modified
        .headers()
        .get(header::ACCESS_CONTROL_EXPOSE_HEADERS)
        .and_then(|value| value.to_str().ok())
        .ok_or("missing Access-Control-Expose-Headers on 304 thumbnail")?;
    for expected_header in required_exposed {
        assert!(
            not_modified_expose.contains(expected_header),
            "304 thumbnail Access-Control-Expose-Headers `{not_modified_expose}` missing `{expected_header}`"
        );
    }

    // 3. HEAD error response preserves X-Stratomicon-Error-Code and thumbnail expose headers.
    {
        let core = state.core().lock_core()?;
        core.set_os_thumbnail_backend(Arc::new(FakeOsBackend {
            behavior: FakeBackendBehavior::Unsupported,
        }));
    }
    let unsupported_head = router
        .clone()
        .oneshot(
            Request::builder()
                .method(Method::HEAD)
                .uri("/api/thumbnails/vault/md/media/notes.txt")
                .header(header::HOST, "127.0.0.1:3847")
                .header(header::ORIGIN, origin)
                .body(Body::empty())?,
        )
        .await?;
    assert_eq!(unsupported_head.status(), StatusCode::UNPROCESSABLE_ENTITY);
    assert_eq!(
        unsupported_head
            .headers()
            .get(header::ACCESS_CONTROL_ALLOW_ORIGIN)
            .and_then(|value| value.to_str().ok()),
        Some(origin)
    );
    let error_expose = unsupported_head
        .headers()
        .get(header::ACCESS_CONTROL_EXPOSE_HEADERS)
        .and_then(|value| value.to_str().ok())
        .ok_or("missing Access-Control-Expose-Headers on thumbnail error")?;
    for expected_header in required_exposed {
        assert!(
            error_expose.contains(expected_header),
            "error thumbnail Access-Control-Expose-Headers `{error_expose}` missing `{expected_header}`"
        );
    }
    assert_eq!(
        unsupported_head
            .into_body()
            .collect()
            .await?
            .to_bytes()
            .as_ref(),
        b"",
        "HEAD unsupported thumbnail response must emit an empty body"
    );

    // 4. Non-thumbnail route still receives the default expose headers from middleware.
    let stats_response = router
        .oneshot(
            Request::builder()
                .method(Method::GET)
                .uri("/api/thumbnails/stats")
                .header(header::HOST, "127.0.0.1:3847")
                .header(header::ORIGIN, origin)
                .body(Body::empty())?,
        )
        .await?;
    assert_eq!(stats_response.status(), StatusCode::OK);
    assert_eq!(
        stats_response
            .headers()
            .get(header::ACCESS_CONTROL_EXPOSE_HEADERS)
            .and_then(|value| value.to_str().ok()),
        Some("ETag, Accept-Ranges, Content-Range, Content-Length")
    );
    Ok(())
}

#[tokio::test]
async fn http_head_vault_thumbnail_returns_exact_metadata_headers_empty_body_and_304(
) -> Result<(), Box<dyn std::error::Error>> {
    let vault_guard = TempDirGuard::create("head-vault")?;
    let cache_guard = TempDirGuard::create("head-cache")?;
    let vault_dir = vault_guard.path();
    fs::create_dir_all(vault_dir.join("media"))?;
    fs::write(vault_dir.join("media/anim.gif"), minimal_animated_gif())?;

    let state = ServerState::new(RuntimeMode::LocalVault);
    {
        let mut core = state.core().lock_core()?;
        core.set_thumbnail_cache_dir(cache_guard.path().join("thumbs"));
        core.set_os_thumbnail_backend(Arc::new(FakeOsBackend {
            behavior: FakeBackendBehavior::ValidPng(minimal_valid_png_1x1()),
        }));
        core.open_vault(&vault_dir.to_string_lossy(), false)?;
    }

    let router = build_router(state);

    // 1. Cold HEAD generates and caches thumbnail, returning empty body and exact Content-Length.
    let cold_head = router
        .clone()
        .oneshot(
            Request::builder()
                .method(Method::HEAD)
                .uri("/api/thumbnails/vault/md/media/anim.gif")
                .header(header::HOST, "127.0.0.1:3847")
                .body(Body::empty())?,
        )
        .await?;
    assert_eq!(cold_head.status(), StatusCode::OK);
    let cold_length = cold_head
        .headers()
        .get(header::CONTENT_LENGTH)
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.parse::<usize>().ok())
        .ok_or("missing Content-Length on cold HEAD")?;
    assert!(cold_length > 0);
    assert_eq!(
        cold_head
            .headers()
            .get("x-stratomicon-thumbnail-cache-hit")
            .and_then(|value| value.to_str().ok()),
        Some("false")
    );
    let etag = cold_head
        .headers()
        .get(header::ETAG)
        .and_then(|value| value.to_str().ok())
        .ok_or("missing ETag on cold HEAD")?
        .to_owned();
    assert_eq!(
        cold_head.into_body().collect().await?.to_bytes().as_ref(),
        b""
    );

    // 2. Warm HEAD uses header-only cache hit with matching Content-Length and empty body.
    let warm_head = router
        .clone()
        .oneshot(
            Request::builder()
                .method(Method::HEAD)
                .uri("/api/thumbnails/vault/md/media/anim.gif")
                .header(header::HOST, "127.0.0.1:3847")
                .body(Body::empty())?,
        )
        .await?;
    assert_eq!(warm_head.status(), StatusCode::OK);
    assert_eq!(
        warm_head
            .headers()
            .get("x-stratomicon-thumbnail-cache-hit")
            .and_then(|value| value.to_str().ok()),
        Some("true")
    );
    assert_eq!(
        warm_head
            .headers()
            .get(header::CONTENT_LENGTH)
            .and_then(|value| value.to_str().ok())
            .and_then(|value| value.parse::<usize>().ok()),
        Some(cold_length)
    );
    assert_eq!(
        warm_head
            .headers()
            .get("x-stratomicon-thumbnail-animated")
            .and_then(|value| value.to_str().ok()),
        Some("true")
    );
    assert_eq!(
        warm_head
            .headers()
            .get("x-stratomicon-thumbnail-width")
            .and_then(|value| value.to_str().ok()),
        Some("1")
    );
    assert_eq!(
        warm_head
            .headers()
            .get("x-stratomicon-thumbnail-height")
            .and_then(|value| value.to_str().ok()),
        Some("1")
    );
    assert_eq!(
        warm_head.into_body().collect().await?.to_bytes().as_ref(),
        b""
    );

    // 3. GET matches exact Content-Length and body byte length.
    let full_get = router
        .clone()
        .oneshot(
            Request::builder()
                .method(Method::GET)
                .uri("/api/thumbnails/vault/md/media/anim.gif")
                .header(header::HOST, "127.0.0.1:3847")
                .body(Body::empty())?,
        )
        .await?;
    assert_eq!(full_get.status(), StatusCode::OK);
    let body_bytes = full_get.into_body().collect().await?.to_bytes();
    assert_eq!(body_bytes.len(), cold_length);

    // 4. Conditional HEAD with matching If-None-Match returns 304 Not Modified.
    let head_304 = router
        .oneshot(
            Request::builder()
                .method(Method::HEAD)
                .uri("/api/thumbnails/vault/md/media/anim.gif")
                .header(header::HOST, "127.0.0.1:3847")
                .header(header::IF_NONE_MATCH, &etag)
                .body(Body::empty())?,
        )
        .await?;
    assert_eq!(head_304.status(), StatusCode::NOT_MODIFIED);
    assert_eq!(
        head_304.into_body().collect().await?.to_bytes().as_ref(),
        b""
    );
    Ok(())
}

#[tokio::test]
async fn http_clear_thumbnail_cache_validates_bounded_optional_empty_json_body(
) -> Result<(), Box<dyn std::error::Error>> {
    let cache_guard = TempDirGuard::create("clear-body-validation")?;
    let state = ServerState::new(RuntimeMode::LocalVault);
    {
        let core = state.core().lock_core()?;
        core.set_thumbnail_cache_dir(cache_guard.path().join("thumbs"));
    }
    let router = build_router(state);

    // 1. Empty body succeeds with 200 OK.
    let empty_response = router
        .clone()
        .oneshot(
            Request::builder()
                .method(Method::POST)
                .uri("/api/thumbnails/clear")
                .header(header::HOST, "127.0.0.1:3847")
                .body(Body::empty())?,
        )
        .await?;
    assert_eq!(empty_response.status(), StatusCode::OK);

    // 2. Canonical empty JSON object `{}` succeeds with 200 OK.
    let empty_object_response = router
        .clone()
        .oneshot(
            Request::builder()
                .method(Method::POST)
                .uri("/api/thumbnails/clear")
                .header(header::HOST, "127.0.0.1:3847")
                .header(header::CONTENT_TYPE, "application/json")
                .body(Body::from("{}"))?,
        )
        .await?;
    assert_eq!(empty_object_response.status(), StatusCode::OK);

    // 3. Unknown JSON fields fail closed with 400 invalid_json_payload.
    let unknown_field_response = router
        .clone()
        .oneshot(
            Request::builder()
                .method(Method::POST)
                .uri("/api/thumbnails/clear")
                .header(header::HOST, "127.0.0.1:3847")
                .header(header::CONTENT_TYPE, "application/json")
                .body(Body::from(r#"{"unexpected":true}"#))?,
        )
        .await?;
    assert_eq!(unknown_field_response.status(), StatusCode::BAD_REQUEST);
    assert_eq!(
        read_json_body(unknown_field_response).await?["code"],
        "invalid_json_payload"
    );

    // 4. Malformed JSON fails closed with 400 invalid_json_payload.
    let malformed_response = router
        .oneshot(
            Request::builder()
                .method(Method::POST)
                .uri("/api/thumbnails/clear")
                .header(header::HOST, "127.0.0.1:3847")
                .header(header::CONTENT_TYPE, "application/json")
                .body(Body::from("not-json"))?,
        )
        .await?;
    assert_eq!(malformed_response.status(), StatusCode::BAD_REQUEST);
    assert_eq!(
        read_json_body(malformed_response).await?["code"],
        "invalid_json_payload"
    );
    Ok(())
}
