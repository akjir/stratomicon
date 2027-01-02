// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Unit tests for the `stratomicon-plugin://` custom protocol parser and HTTP response builder.

use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

use stratomicon_core::{CoreError, RuntimeMode};
use stratomicon_library::{encode_base64, sha256_bytes};
use stratomicon_plugin::PluginError;
use tauri::http::header::HeaderValue;

use super::*;

static TEMP_DIR_SEQUENCE: AtomicU64 = AtomicU64::new(0);

fn unique_temp_dir(label: &str) -> PathBuf {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .expect("clock after epoch")
        .as_nanos();
    let sequence = TEMP_DIR_SEQUENCE.fetch_add(1, Ordering::Relaxed);
    std::env::temp_dir().join(format!(
        "stratomicon-protocol-{label}-{}-{nanos}-{sequence}",
        std::process::id()
    ))
}

struct TestProtocolResponse {
    body: Vec<u8>,
    content_type: String,
    status_code: u16,
}

fn build_plugin_protocol_http_response(
    state: &AppState,
    method: &HttpMethod,
    uri_path: &str,
    raw_origin: Option<&str>,
    raw_if_none_match: Option<&str>,
    raw_range: Option<&str>,
) -> HttpResponse<Vec<u8>> {
    let mut headers = HeaderMap::new();
    if let Some(origin) = raw_origin {
        if let Ok(value) = HeaderValue::from_str(origin) {
            headers.insert(ORIGIN, value);
        }
    }
    if let Some(if_none_match) = raw_if_none_match {
        if let Ok(value) = HeaderValue::from_str(if_none_match) {
            headers.insert(IF_NONE_MATCH, value);
        }
    }
    if let Some(range) = raw_range {
        if let Ok(value) = HeaderValue::from_str(range) {
            headers.insert(RANGE, value);
        }
    }
    build_plugin_protocol_http_response_from_headers(state, method, uri_path, &headers)
}

fn resolve_protocol_response(state: &AppState, raw_uri_path: &str) -> TestProtocolResponse {
    let response = build_plugin_protocol_http_response(
        state,
        &HttpMethod::GET,
        raw_uri_path,
        None,
        None,
        None,
    );
    let content_type = response
        .headers()
        .get("Content-Type")
        .and_then(|value| value.to_str().ok())
        .unwrap_or("")
        .to_owned();
    TestProtocolResponse {
        status_code: response.status().as_u16(),
        content_type,
        body: response.into_body(),
    }
}

#[test]
fn protocol_parser_accepts_valid_routes_and_rejects_traversal_and_null_smuggling() {
    assert_eq!(
        parse_protocol_route("/plugins/app-pdf/ui/app-pdf.js"),
        Ok(PluginProtocolRoute::PluginAsset {
            asset_path: "ui/app-pdf.js".into(),
            plugin_id: "app-pdf".into(),
        })
    );
    assert_eq!(
        parse_protocol_route("/vault/docs/my%20manual.pdf?v=1"),
        Ok(PluginProtocolRoute::VaultFile {
            relative_path: "docs/my manual.pdf".into(),
        })
    );

    for bad_uri in [
        "/",
        "/unknown/file.js",
        "/plugins/../ui/app-pdf.js",
        "/plugins/%2e%2e/ui/app-pdf.js",
        "/plugins/BadId/ui/app-pdf.js",
        "/plugins/app-pdf/../secret.txt",
        "/plugins/app-pdf/%2e%2e/secret.txt",
        "/plugins/app-pdf/ui/bad%00.js",
        "/vault/..%2fetc/passwd",
        "/vault/.stratomicon/index.sqlite3",
        "/vault/docs\\secret.pdf",
    ] {
        assert!(
            parse_protocol_route(bad_uri).is_err(),
            "expected rejection for `{bad_uri}`"
        );
    }
}

#[test]
fn protocol_resolver_serves_core_pdf_assets_and_blocks_escapes() {
    let core_plugins = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("..")
        .join("..")
        .join("plugins")
        .join("core");
    let state = AppState::new(RuntimeMode::LocalVault);
    state
        .core()
        .configure_core_plugins_dir(&core_plugins)
        .expect("core plugins must load");

    let script = resolve_protocol_response(&state, "/plugins/app-pdf/ui/app-pdf.js");
    assert_eq!(script.status_code, 200);
    assert_eq!(script.content_type, "text/javascript; charset=utf-8");
    assert!(
        String::from_utf8_lossy(&script.body).contains("StratomiconPdfViewer"),
        "served asset must contain Web Component source"
    );

    let missing = resolve_protocol_response(&state, "/plugins/app-pdf/ui/does-not-exist.js");
    assert_eq!(missing.status_code, 404);

    let escape = resolve_protocol_response(&state, "/plugins/app-pdf/../../Cargo.toml");
    assert_eq!(escape.status_code, 400);
}

#[test]
fn protocol_http_response_emits_etag_cache_control_expose_headers_and_returns_304_on_if_none_match()
{
    let core_plugins = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("..")
        .join("..")
        .join("plugins")
        .join("core");
    let state = AppState::new(RuntimeMode::LocalVault);
    state
        .core()
        .configure_core_plugins_dir(&core_plugins)
        .expect("core plugins must load");

    let initial = build_plugin_protocol_http_response(
        &state,
        &HttpMethod::GET,
        "/plugins/app-pdf/ui/app-pdf.js",
        Some("tauri://localhost"),
        None,
        None,
    );
    assert_eq!(initial.status().as_u16(), 200);
    assert_eq!(
        initial
            .headers()
            .get("Cache-Control")
            .and_then(|value| value.to_str().ok()),
        Some("no-cache")
    );
    assert_eq!(
        initial
            .headers()
            .get("Access-Control-Expose-Headers")
            .and_then(|value| value.to_str().ok()),
        Some("ETag, Accept-Ranges, Content-Range, Content-Length")
    );
    assert_eq!(
        initial
            .headers()
            .get("Accept-Ranges")
            .and_then(|value| value.to_str().ok()),
        Some("bytes")
    );
    let etag = initial
        .headers()
        .get("ETag")
        .and_then(|value| value.to_str().ok())
        .expect("200 response must emit ETag")
        .to_owned();
    assert!(etag.starts_with('"') && etag.ends_with('"'));
    assert_ne!(initial.body().as_slice(), b"");

    let cached = build_plugin_protocol_http_response(
        &state,
        &HttpMethod::GET,
        "/plugins/app-pdf/ui/app-pdf.js",
        Some("tauri://localhost"),
        Some(&etag),
        None,
    );
    assert_eq!(cached.status().as_u16(), 304);
    assert_eq!(cached.body().as_slice(), b"");
    assert_eq!(
        cached
            .headers()
            .get("ETag")
            .and_then(|value| value.to_str().ok()),
        Some(etag.as_str())
    );
    assert_eq!(
        cached
            .headers()
            .get("Access-Control-Expose-Headers")
            .and_then(|value| value.to_str().ok()),
        Some("ETag, Accept-Ranges, Content-Range, Content-Length")
    );

    let weak_cached = build_plugin_protocol_http_response(
        &state,
        &HttpMethod::GET,
        "/plugins/app-pdf/ui/app-pdf.js",
        Some("tauri://localhost"),
        Some(&format!("\"other\", W/{etag}")),
        None,
    );
    assert_eq!(weak_cached.status().as_u16(), 304);
    assert_eq!(weak_cached.body().as_slice(), b"");

    let mismatched_response = build_plugin_protocol_http_response(
        &state,
        &HttpMethod::GET,
        "/plugins/app-pdf/ui/app-pdf.js",
        Some("tauri://localhost"),
        Some("\"00000000000000000000000000000000\""),
        None,
    );
    assert_eq!(mismatched_response.status().as_u16(), 200);
    assert_ne!(mismatched_response.body().as_slice(), b"");
}

#[test]
fn protocol_http_response_handles_options_preflight_without_file_reads() {
    // Empty AppState with no open vault and no plugins loaded: OPTIONS must still return 204.
    let state = AppState::new(RuntimeMode::LocalVault);
    let trusted = build_plugin_protocol_http_response(
        &state,
        &HttpMethod::OPTIONS,
        "/plugins/nonexistent/ui/missing.js",
        Some("tauri://localhost"),
        None,
        None,
    );
    assert_eq!(trusted.status().as_u16(), 204);
    assert_eq!(trusted.body().as_slice(), b"");
    assert_eq!(
        trusted
            .headers()
            .get("Access-Control-Allow-Origin")
            .and_then(|value| value.to_str().ok()),
        Some("tauri://localhost")
    );
    assert_eq!(
        trusted
            .headers()
            .get("Access-Control-Allow-Methods")
            .and_then(|value| value.to_str().ok()),
        Some("GET, HEAD, OPTIONS")
    );
    assert_eq!(
        trusted
            .headers()
            .get("Access-Control-Allow-Headers")
            .and_then(|value| value.to_str().ok()),
        Some("Range, If-None-Match, If-Range")
    );

    let untrusted = build_plugin_protocol_http_response(
        &state,
        &HttpMethod::OPTIONS,
        "/vault/secret.pdf",
        Some("https://evil.example"),
        None,
        None,
    );
    assert_eq!(untrusted.status().as_u16(), 204);
    assert_eq!(untrusted.body().as_slice(), b"");
    assert!(
        untrusted
            .headers()
            .get("Access-Control-Allow-Origin")
            .is_none(),
        "untrusted origin must not receive Access-Control-Allow-Origin on OPTIONS preflight"
    );
}

#[test]
fn protocol_http_response_supports_plugin_asset_range_206_416_and_304() {
    let core_plugins = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("..")
        .join("..")
        .join("plugins")
        .join("core");
    let state = AppState::new(RuntimeMode::LocalVault);
    state
        .core()
        .configure_core_plugins_dir(&core_plugins)
        .expect("core plugins must load");

    let full = build_plugin_protocol_http_response(
        &state,
        &HttpMethod::GET,
        "/plugins/app-pdf/ui/app-pdf.js",
        Some("tauri://localhost"),
        None,
        None,
    );
    assert_eq!(full.status().as_u16(), 200);
    let total_len = full.body().len();
    assert!(total_len > 32);
    let etag = full
        .headers()
        .get("ETag")
        .and_then(|value| value.to_str().ok())
        .expect("plugin asset ETag")
        .to_owned();

    let not_modified = build_plugin_protocol_http_response(
        &state,
        &HttpMethod::GET,
        "/plugins/app-pdf/ui/app-pdf.js",
        Some("tauri://localhost"),
        Some(&etag),
        Some("bytes=0-15"),
    );
    assert_eq!(not_modified.status().as_u16(), 304);
    assert_eq!(not_modified.body().as_slice(), b"");

    let partial = build_plugin_protocol_http_response(
        &state,
        &HttpMethod::GET,
        "/plugins/app-pdf/ui/app-pdf.js",
        Some("tauri://localhost"),
        None,
        Some("bytes=0-15"),
    );
    assert_eq!(partial.status().as_u16(), 206);
    assert_eq!(partial.body().as_slice(), &full.body()[0..=15]);
    assert_eq!(
        partial
            .headers()
            .get("Content-Range")
            .and_then(|value| value.to_str().ok()),
        Some(format!("bytes 0-15/{total_len}").as_str())
    );
    assert_eq!(
        partial
            .headers()
            .get("Content-Length")
            .and_then(|value| value.to_str().ok()),
        Some("16")
    );
    assert_eq!(
        partial
            .headers()
            .get("Access-Control-Expose-Headers")
            .and_then(|value| value.to_str().ok()),
        Some("ETag, Accept-Ranges, Content-Range, Content-Length")
    );

    let unsatisfiable = build_plugin_protocol_http_response(
        &state,
        &HttpMethod::GET,
        "/plugins/app-pdf/ui/app-pdf.js",
        Some("tauri://localhost"),
        None,
        Some(&format!("bytes={}-{}", total_len + 10, total_len + 20)),
    );
    assert_eq!(unsatisfiable.status().as_u16(), 416);
    assert_eq!(unsatisfiable.body().as_slice(), b"");
    assert_eq!(
        unsatisfiable
            .headers()
            .get("Content-Range")
            .and_then(|value| value.to_str().ok()),
        Some(format!("bytes */{total_len}").as_str())
    );
}

#[test]
fn protocol_status_code_maps_413_409_and_403_ipc_errors() {
    let cases = [
        (
            IpcError::Core(CoreError::RawTextFileTooLarge {
                length: 2_048,
                max_length: 1_024,
            }),
            413,
        ),
        (IpcError::Core(CoreError::PathExcluded), 403),
        (IpcError::Core(CoreError::StaleVaultEpoch), 409),
        (
            IpcError::Core(CoreError::Plugin(PluginError::CorePluginHashMismatch)),
            403,
        ),
        (
            IpcError::Core(CoreError::Plugin(PluginError::CorePluginNotWhitelisted)),
            403,
        ),
        (
            IpcError::Core(CoreError::Plugin(PluginError::PermissionDenied {
                permission: "file:read",
            })),
            403,
        ),
    ];
    for (error, expected_status) in cases {
        assert_eq!(
            status_code_for_ipc_error(&error),
            expected_status,
            "unexpected HTTP status for error code `{}`",
            error.code()
        );
    }
}

#[test]
fn protocol_http_response_supports_vault_file_range_206_416_and_zero_read_304() {
    let vault_dir = unique_temp_dir("range");
    let _ = std::fs::remove_dir_all(&vault_dir);
    std::fs::create_dir_all(&vault_dir).expect("create vault dir");
    std::fs::write(vault_dir.join("sample.pdf"), b"%PDF-1.7\n0123456789ABCDEF").expect("write");

    let state = AppState::new(RuntimeMode::LocalVault);
    let _ = state
        .core()
        .open_vault(vault_dir.to_str().expect("utf8 path"), false)
        .expect("open vault");

    let full = build_plugin_protocol_http_response(
        &state,
        &HttpMethod::GET,
        "/vault/sample.pdf",
        Some("tauri://localhost"),
        None,
        None,
    );
    assert_eq!(full.status().as_u16(), 200);
    assert_eq!(
        full.headers()
            .get("Accept-Ranges")
            .and_then(|value| value.to_str().ok()),
        Some("bytes")
    );
    let etag = full
        .headers()
        .get("ETag")
        .and_then(|value| value.to_str().ok())
        .expect("vault file must emit ETag")
        .to_owned();

    let not_modified = build_plugin_protocol_http_response(
        &state,
        &HttpMethod::GET,
        "/vault/sample.pdf",
        Some("tauri://localhost"),
        Some(&etag),
        Some("bytes=0-3"),
    );
    assert_eq!(not_modified.status().as_u16(), 304);
    assert_eq!(not_modified.body().as_slice(), b"");

    let partial = build_plugin_protocol_http_response(
        &state,
        &HttpMethod::GET,
        "/vault/sample.pdf",
        Some("tauri://localhost"),
        None,
        Some("bytes=0-7"),
    );
    assert_eq!(partial.status().as_u16(), 206);
    assert_eq!(partial.body().as_slice(), b"%PDF-1.7");
    assert_eq!(
        partial
            .headers()
            .get("Content-Range")
            .and_then(|value| value.to_str().ok()),
        Some("bytes 0-7/25")
    );

    let suffix = build_plugin_protocol_http_response(
        &state,
        &HttpMethod::GET,
        "/vault/sample.pdf",
        Some("tauri://localhost"),
        None,
        Some("bytes=-6"),
    );
    assert_eq!(suffix.status().as_u16(), 206);
    assert_eq!(suffix.body().as_slice(), b"ABCDEF");
    assert_eq!(
        suffix
            .headers()
            .get("Content-Range")
            .and_then(|value| value.to_str().ok()),
        Some("bytes 19-24/25")
    );

    let unsatisfiable = build_plugin_protocol_http_response(
        &state,
        &HttpMethod::GET,
        "/vault/sample.pdf",
        Some("tauri://localhost"),
        None,
        Some("bytes=100-200"),
    );
    assert_eq!(unsatisfiable.status().as_u16(), 416);
    assert_eq!(unsatisfiable.body().as_slice(), b"");
    assert_eq!(
        unsatisfiable
            .headers()
            .get("Content-Range")
            .and_then(|value| value.to_str().ok()),
        Some("bytes */25")
    );

    let _ = std::fs::remove_dir_all(&vault_dir);
}

fn compute_crc32(bytes: &[u8]) -> u32 {
    let mut crc: u32 = 0xFFFF_FFFF;
    for &byte in bytes {
        crc ^= u32::from(byte);
        for _ in 0..8 {
            let mask = (crc & 1).wrapping_neg();
            crc = (crc >> 1) ^ (0xEDB8_8320 & mask);
        }
    }
    !crc
}

fn build_stored_zip(entries: &[(&str, &[u8])]) -> Vec<u8> {
    let mut archive = Vec::new();
    let mut central_dir = Vec::new();
    for &(name, data) in entries {
        let offset = u32::try_from(archive.len()).unwrap_or(u32::MAX);
        let crc = compute_crc32(data);
        let size = u32::try_from(data.len()).unwrap_or(u32::MAX);
        let name_bytes = name.as_bytes();
        let name_len = u16::try_from(name_bytes.len()).unwrap_or(u16::MAX);

        archive.extend_from_slice(&0x0403_4B50_u32.to_le_bytes());
        archive.extend_from_slice(&20_u16.to_le_bytes());
        archive.extend_from_slice(&0_u16.to_le_bytes());
        archive.extend_from_slice(&0_u16.to_le_bytes());
        archive.extend_from_slice(&0_u16.to_le_bytes());
        archive.extend_from_slice(&0_u16.to_le_bytes());
        archive.extend_from_slice(&crc.to_le_bytes());
        archive.extend_from_slice(&size.to_le_bytes());
        archive.extend_from_slice(&size.to_le_bytes());
        archive.extend_from_slice(&name_len.to_le_bytes());
        archive.extend_from_slice(&0_u16.to_le_bytes());
        archive.extend_from_slice(name_bytes);
        archive.extend_from_slice(data);

        central_dir.extend_from_slice(&0x0201_4B50_u32.to_le_bytes());
        central_dir.extend_from_slice(&20_u16.to_le_bytes());
        central_dir.extend_from_slice(&20_u16.to_le_bytes());
        central_dir.extend_from_slice(&0_u16.to_le_bytes());
        central_dir.extend_from_slice(&0_u16.to_le_bytes());
        central_dir.extend_from_slice(&0_u16.to_le_bytes());
        central_dir.extend_from_slice(&0_u16.to_le_bytes());
        central_dir.extend_from_slice(&crc.to_le_bytes());
        central_dir.extend_from_slice(&size.to_le_bytes());
        central_dir.extend_from_slice(&size.to_le_bytes());
        central_dir.extend_from_slice(&name_len.to_le_bytes());
        central_dir.extend_from_slice(&0_u16.to_le_bytes());
        central_dir.extend_from_slice(&0_u16.to_le_bytes());
        central_dir.extend_from_slice(&0_u16.to_le_bytes());
        central_dir.extend_from_slice(&0_u16.to_le_bytes());
        central_dir.extend_from_slice(&0_u32.to_le_bytes());
        central_dir.extend_from_slice(&offset.to_le_bytes());
        central_dir.extend_from_slice(name_bytes);
    }
    let cd_offset = u32::try_from(archive.len()).unwrap_or(u32::MAX);
    let cd_size = u32::try_from(central_dir.len()).unwrap_or(u32::MAX);
    let count = u16::try_from(entries.len()).unwrap_or(u16::MAX);
    archive.extend_from_slice(&central_dir);
    archive.extend_from_slice(&0x0605_4B50_u32.to_le_bytes());
    archive.extend_from_slice(&0_u16.to_le_bytes());
    archive.extend_from_slice(&0_u16.to_le_bytes());
    archive.extend_from_slice(&count.to_le_bytes());
    archive.extend_from_slice(&count.to_le_bytes());
    archive.extend_from_slice(&cd_size.to_le_bytes());
    archive.extend_from_slice(&cd_offset.to_le_bytes());
    archive.extend_from_slice(&0_u16.to_le_bytes());
    archive
}

#[test]
fn protocol_resolver_serves_assets_directly_from_nomp_archive_with_version_precedence() {
    let temp_dir = unique_temp_dir("nomp");
    let _ = std::fs::remove_dir_all(&temp_dir);
    std::fs::create_dir_all(temp_dir.join("sample").join("ui")).expect("create folder");
    std::fs::write(
        temp_dir.join("sample").join("plugin.nom"),
        "NOM 1.0.0\n\nplugin 1sAmPlE001 2026-12-06T00:00:00Z {\n    plugin_spec 0.5.0\n    id sample\n    name \"Sample\"\n    version 0.1.0\n    origin core\n\n    ui ui-main 2026-12-06T00:00:00Z {\n        entry \"ui/app.js\"\n        tag_name stratomicon-sample\n    }\n}\n",
    )
    .expect("write old folder manifest");
    std::fs::write(
        temp_dir.join("sample").join("ui").join("app.js"),
        "export const version = '0.1.0-folder';",
    )
    .expect("write old folder js");

    let archive_bytes = build_stored_zip(&[
        (
            "plugin.nom",
            b"NOM 1.0.0\n\nplugin 1sAmPlE001 2026-12-06T00:00:00Z {\n    plugin_spec 0.5.0\n    id sample\n    name \"Sample\"\n    version 0.2.0\n    origin core\n\n    ui ui-main 2026-12-06T00:00:00Z {\n        entry \"ui/app.js\"\n        tag_name stratomicon-sample\n    }\n}\n",
        ),
        ("ui/app.js", b"export const version = '0.2.0-nomp';"),
    ]);
    std::fs::write(temp_dir.join("sample-0.2.0.nomp"), archive_bytes).expect("write newer nomp");

    let state = AppState::new(RuntimeMode::LocalVault);
    let count = state
        .core()
        .configure_core_plugins_dir(&temp_dir)
        .expect("plugins dir with folder + newer .nomp must load");
    assert_eq!(count, 1);

    let plugins = state.core().list_plugins().expect("list plugins");
    assert_eq!(plugins[0].version, "0.2.0");
    assert_eq!(plugins[0].package_format, "archive");

    let served = resolve_protocol_response(&state, "/plugins/sample/ui/app.js");
    assert_eq!(served.status_code, 200);
    assert_eq!(served.content_type, "text/javascript; charset=utf-8");
    assert_eq!(served.body, b"export const version = '0.2.0-nomp';");

    let _ = std::fs::remove_dir_all(&temp_dir);
}

#[test]
fn protocol_resolver_returns_not_found_for_excluded_app_plugins_while_serving_pdf() {
    let core_plugins = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("..")
        .join("..")
        .join("plugins")
        .join("core");
    let state = AppState::new(RuntimeMode::LocalVault);
    let count = state
        .core()
        .configure_core_plugins_dir_excluding(
            &core_plugins,
            &[stratomicon_core::EXCLUDE_REQUIRED_CORE_PLUGINS],
        )
        .expect("core plugins must load with required plugins excluded");
    assert!(count >= 1);

    let plugins = state.core().list_plugins().expect("list plugins");
    assert!(!plugins.iter().any(|entry| entry.required));
    assert!(plugins.iter().any(|entry| entry.id == "app-pdf"));

    let excluded_docs = resolve_protocol_response(&state, "/plugins/app-docs/ui/app-docs.js");
    assert_eq!(excluded_docs.status_code, 404);

    let excluded_log = resolve_protocol_response(&state, "/plugins/app-log/ui/app-log.js");
    assert_eq!(excluded_log.status_code, 404);

    let excluded_sync = resolve_protocol_response(&state, "/plugins/app-sync/ui/app-sync.js");
    assert_eq!(excluded_sync.status_code, 404);

    // Optional Core plugins remain available when only required Core plugins are excluded.
    let optional_media = resolve_protocol_response(&state, "/plugins/app-media/ui/app-media.js");
    assert_eq!(optional_media.status_code, 200);
    let optional_gallery =
        resolve_protocol_response(&state, "/plugins/app-gallery/ui/app-gallery.js");
    assert_eq!(optional_gallery.status_code, 200);
    let optional_graph = resolve_protocol_response(&state, "/plugins/app-graph/ui/app-graph.js");
    assert_eq!(optional_graph.status_code, 200);

    let pdf_asset = resolve_protocol_response(&state, "/plugins/app-pdf/ui/app-pdf.js");
    assert_eq!(pdf_asset.status_code, 200);
    let optional_screenshot =
        resolve_protocol_response(&state, "/plugins/app-screenshot/ui/app-screenshot.js");
    assert_eq!(optional_screenshot.status_code, 200);
    let optional_table = resolve_protocol_response(&state, "/plugins/app-table/ui/app-table.js");
    assert_eq!(optional_table.status_code, 200);

    // Wildcard app-* exclusion (STRATOMICON_DISABLE_APP_PLUGINS=1) excludes all app-* plugins.
    let skeleton_state = AppState::new(RuntimeMode::LocalVault);
    skeleton_state
        .core()
        .configure_core_plugins_dir_excluding(&core_plugins, &["app-*"])
        .expect("core plugins must load with app-* excluded");
    assert_eq!(
        resolve_protocol_response(&skeleton_state, "/plugins/app-docs/ui/app-docs.js").status_code,
        404
    );
    assert_eq!(
        resolve_protocol_response(&skeleton_state, "/plugins/app-media/ui/app-media.js")
            .status_code,
        404
    );
    assert_eq!(
        resolve_protocol_response(&skeleton_state, "/plugins/app-gallery/ui/app-gallery.js")
            .status_code,
        404
    );
    assert_eq!(
        resolve_protocol_response(&skeleton_state, "/plugins/app-graph/ui/app-graph.js")
            .status_code,
        404
    );
    assert_eq!(
        resolve_protocol_response(&skeleton_state, "/plugins/app-pdf/ui/app-pdf.js").status_code,
        404
    );
    assert_eq!(
        resolve_protocol_response(
            &skeleton_state,
            "/plugins/app-screenshot/ui/app-screenshot.js"
        )
        .status_code,
        404
    );
    assert_eq!(
        resolve_protocol_response(&skeleton_state, "/plugins/app-table/ui/app-table.js")
            .status_code,
        404
    );
}

#[test]
fn protocol_resolver_blocks_disabled_plugin_assets_with_forbidden() {
    let core_plugins = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("..")
        .join("..")
        .join("plugins")
        .join("core");
    let state = AppState::new(RuntimeMode::LocalVault);
    state
        .core()
        .configure_core_plugins_dir(&core_plugins)
        .expect("core plugins must load");

    assert_eq!(
        resolve_protocol_response(&state, "/plugins/app-pdf/ui/app-pdf.js").status_code,
        200
    );
    let disabled = state
        .set_plugin_enabled("app-pdf", false)
        .expect("disabling app-pdf plugin must succeed");
    assert!(!disabled.active);
    assert_eq!(
        resolve_protocol_response(&state, "/plugins/app-pdf/ui/app-pdf.js").status_code,
        403
    );

    let reenabled = state
        .set_plugin_enabled("app-pdf", true)
        .expect("re-enabling app-pdf plugin must succeed");
    assert!(reenabled.active);
    assert_eq!(
        resolve_protocol_response(&state, "/plugins/app-pdf/ui/app-pdf.js").status_code,
        200
    );

    assert_eq!(
        resolve_protocol_response(&state, "/plugins/app-gallery/ui/app-gallery.js").status_code,
        200
    );
    let disabled_media = state
        .set_plugin_enabled("app-media", false)
        .expect("disabling optional app-media must succeed");
    assert!(!disabled_media.active);
    assert_eq!(
        resolve_protocol_response(&state, "/plugins/app-media/ui/app-media.js").status_code,
        403
    );
    assert_eq!(
        resolve_protocol_response(&state, "/plugins/app-gallery/ui/app-gallery.js").status_code,
        403
    );
    assert_eq!(
        resolve_protocol_response(&state, "/plugins/app-screenshot/ui/app-screenshot.js")
            .status_code,
        403
    );
    let _ = state
        .set_plugin_enabled("app-media", true)
        .expect("re-enabling app-media must succeed");
    assert_eq!(
        resolve_protocol_response(&state, "/plugins/app-gallery/ui/app-gallery.js").status_code,
        200
    );
    assert_eq!(
        resolve_protocol_response(&state, "/plugins/app-screenshot/ui/app-screenshot.js")
            .status_code,
        200
    );
}

#[test]
fn plugin_protocol_cors_allows_only_tauri_webview_and_plugin_self_origins() {
    for allowed in [
        "tauri://localhost",
        "http://tauri.localhost",
        "https://tauri.localhost",
        "stratomicon-plugin://localhost",
        "http://stratomicon-plugin.localhost",
        "https://stratomicon-plugin.localhost",
    ] {
        assert_eq!(
            allowed_plugin_protocol_origin(Some(allowed)),
            Some(allowed),
            "expected CORS allow for `{allowed}`"
        );
    }
    for blocked in [
        None,
        Some(""),
        Some("*"),
        Some("null"),
        Some("https://evil.example"),
        Some("http://tauri.localhost.evil.com"),
        Some("http://stratomicon-plugin.localhost.evil.com"),
        Some("stratomicon-plugin://evil.example"),
        Some("http://127.0.0.1:3847"),
    ] {
        assert_eq!(
            allowed_plugin_protocol_origin(blocked),
            None,
            "expected CORS rejection for `{blocked:?}`"
        );
    }
}

#[test]
fn plugin_protocol_serves_core_plugin_module_with_plugin_self_origin_cors() {
    let core_plugins = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("..")
        .join("..")
        .join("plugins")
        .join("core");
    let state = AppState::new(RuntimeMode::LocalVault);
    state
        .core()
        .configure_core_plugins_dir(&core_plugins)
        .expect("core plugins must load");

    for iframe_origin in [
        "stratomicon-plugin://localhost",
        "http://stratomicon-plugin.localhost",
        "https://stratomicon-plugin.localhost",
    ] {
        let response = build_plugin_protocol_http_response(
            &state,
            &HttpMethod::GET,
            "/plugins/app-pdf/ui/app-pdf.js",
            Some(iframe_origin),
            None,
            None,
        );
        assert_eq!(response.status().as_u16(), 200);
        assert_eq!(
            response
                .headers()
                .get("Access-Control-Allow-Origin")
                .and_then(|value| value.to_str().ok()),
            Some(iframe_origin),
            "plugin origin `{iframe_origin}` must receive CORS header for ES modules"
        );
    }
}

#[test]
fn tauri_csp_allows_all_three_plugin_protocol_origins_across_asset_directives() {
    let config_path = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("tauri.conf.json");
    let raw = std::fs::read_to_string(&config_path).expect("read tauri.conf.json");
    let parsed: serde_json::Value = serde_json::from_str(&raw).expect("parse tauri.conf.json");
    let csp = parsed["app"]["security"]["csp"]
        .as_str()
        .expect("tauri.conf.json must declare app.security.csp");
    for directive in [
        "script-src",
        "style-src",
        "img-src",
        "media-src",
        "connect-src",
        "frame-src",
        "object-src",
    ] {
        let segment = csp
            .split(';')
            .map(str::trim)
            .find(|part| part.starts_with(directive))
            .expect("CSP directive must exist");
        for origin in [
            "stratomicon-plugin:",
            "http://stratomicon-plugin.localhost",
            "https://stratomicon-plugin.localhost",
        ] {
            assert!(
                segment.contains(origin),
                "CSP `{directive}` must allow `{origin}`, got `{segment}`"
            );
        }
        if directive == "script-src" {
            for forbidden in ["blob:", "'unsafe-inline'", "'unsafe-eval'", "'sha256-"] {
                assert!(
                    !segment.contains(forbidden),
                    "host CSP `script-src` must stay locked down without `{forbidden}`, got `{segment}`"
                );
            }
        }
    }
}

#[test]
fn protocol_emits_sandbox_csp_on_active_docs_and_isolates_vault_cors() {
    let workspace = unique_temp_dir("csp-cors");
    let _ = std::fs::remove_dir_all(&workspace);
    let vault_dir = workspace.join("vault");
    let ext_plugin_dir = vault_dir
        .join(".stratomicon")
        .join("plugins")
        .join("ext-active");
    std::fs::create_dir_all(ext_plugin_dir.join("ui")).expect("create ext plugin dir");
    std::fs::write(
        vault_dir.join("page.html"),
        "<!doctype html><script>1</script>",
    )
    .expect("write html");
    std::fs::write(
        vault_dir.join("diagram.svg"),
        "<svg xmlns=\"http://www.w3.org/2000/svg\"></svg>",
    )
    .expect("write svg");
    std::fs::write(vault_dir.join("sample.pdf"), b"%PDF-1.7\n1234567890").expect("write pdf");
    std::fs::write(
        ext_plugin_dir.join("plugin.nom"),
        concat!(
            "NOM 1.0.0\n\n",
            "plugin 7eXtAcT001 2026-12-06T00:00:00Z {\n",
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
    std::fs::write(ext_plugin_dir.join("ui").join("entry.js"), "export {};").expect("write js");
    std::fs::write(
        ext_plugin_dir.join("ui").join("evil.html"),
        "<!doctype html><script>alert(1)</script>",
    )
    .expect("write ext html");
    std::fs::write(
        ext_plugin_dir.join("ui").join("icon.svg"),
        "<svg xmlns=\"http://www.w3.org/2000/svg\"></svg>",
    )
    .expect("write ext svg");

    let core_plugins = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("..")
        .join("..")
        .join("plugins")
        .join("core");
    let state = AppState::new(RuntimeMode::LocalVault);
    state
        .core()
        .configure_core_plugins_dir(&core_plugins)
        .expect("load core plugins");
    let _ = state
        .core()
        .open_vault(vault_dir.to_str().expect("utf8 path"), false)
        .expect("open vault");
    let _ = state
        .core()
        .set_allow_external_plugins(true)
        .expect("enable external plugins");

    // 1. Vault active documents must always carry sandbox CSP (GET, HEAD, and 206 Partial).
    for vault_uri in ["/vault/page.html", "/vault/diagram.svg"] {
        for (method, range) in [
            (HttpMethod::GET, None),
            (HttpMethod::HEAD, None),
            (HttpMethod::GET, Some("bytes=0-15")),
        ] {
            let response = build_plugin_protocol_http_response(
                &state,
                &method,
                vault_uri,
                Some("tauri://localhost"),
                None,
                range,
            );
            assert!(
                response.status().as_u16() == 200 || response.status().as_u16() == 206,
                "expected 200/206 for {method} {vault_uri}"
            );
            assert_eq!(
                response
                    .headers()
                    .get("Content-Security-Policy")
                    .and_then(|value| value.to_str().ok()),
                Some("sandbox; default-src 'none'"),
                "active vault document `{vault_uri}` ({method}) must emit sandbox CSP"
            );
        }
    }

    // Non-active vault file must not emit sandbox CSP.
    let pdf_response = build_plugin_protocol_http_response(
        &state,
        &HttpMethod::GET,
        "/vault/sample.pdf",
        Some("tauri://localhost"),
        None,
        None,
    );
    assert_eq!(pdf_response.status().as_u16(), 200);
    assert!(
        pdf_response
            .headers()
            .get("Content-Security-Policy")
            .is_none(),
        "PDF response must not emit sandbox CSP"
    );

    // 2. External plugin HTML/SVG assets must always emit sandbox CSP.
    for ext_uri in [
        "/plugins/ext-active/ui/evil.html",
        "/plugins/ext-active/ui/icon.svg",
    ] {
        let response = build_plugin_protocol_http_response(
            &state,
            &HttpMethod::GET,
            ext_uri,
            Some("tauri://localhost"),
            None,
            None,
        );
        assert_eq!(response.status().as_u16(), 200);
        assert_eq!(
            response
                .headers()
                .get("Content-Security-Policy")
                .and_then(|value| value.to_str().ok()),
            Some("sandbox; default-src 'none'"),
            "external plugin active document `{ext_uri}` must emit sandbox CSP"
        );
    }

    // 3. /vault/* CORS must allow ONLY Tauri WebView origins, NEVER stratomicon-plugin:// origins.
    for webview_origin in [
        "tauri://localhost",
        "http://tauri.localhost",
        "https://tauri.localhost",
    ] {
        let response = build_plugin_protocol_http_response(
            &state,
            &HttpMethod::GET,
            "/vault/sample.pdf",
            Some(webview_origin),
            None,
            None,
        );
        assert_eq!(response.status().as_u16(), 200);
        assert_eq!(
            response
                .headers()
                .get("Access-Control-Allow-Origin")
                .and_then(|value| value.to_str().ok()),
            Some(webview_origin),
            "Tauri WebView origin `{webview_origin}` must receive CORS on /vault/*"
        );
    }

    for plugin_origin in [
        "stratomicon-plugin://localhost",
        "http://stratomicon-plugin.localhost",
        "https://stratomicon-plugin.localhost",
    ] {
        for method in [HttpMethod::GET, HttpMethod::HEAD, HttpMethod::OPTIONS] {
            let response = build_plugin_protocol_http_response(
                &state,
                &method,
                "/vault/sample.pdf",
                Some(plugin_origin),
                None,
                None,
            );
            assert!(
                response
                    .headers()
                    .get("Access-Control-Allow-Origin")
                    .is_none(),
                "plugin origin `{plugin_origin}` must NOT receive CORS on {method} /vault/*"
            );
        }
    }

    let _ = std::fs::remove_dir_all(&workspace);
}

#[test]
fn protocol_head_and_416_short_circuit_nomp_and_vault_without_reading_corrupt_payload() {
    let temp_dir = unique_temp_dir("head-shortcircuit");
    let _ = std::fs::remove_dir_all(&temp_dir);
    let plugins_dir = temp_dir.join("plugins");
    let vault_dir = temp_dir.join("vault");
    std::fs::create_dir_all(&plugins_dir).expect("create plugins dir");
    std::fs::create_dir_all(&vault_dir).expect("create vault dir");

    let payload = b"0123456789abcdefghijklmnopqrstuvwxyz";
    let mut archive_bytes = build_stored_zip(&[
        (
            "plugin.nom",
            b"NOM 1.0.0\n\nplugin 7hEaDnMp01 2026-12-06T00:00:00Z {\n    plugin_spec 0.5.0\n    id head-nomp\n    name \"Head NOMP\"\n    version 0.1.0\n    origin core\n}\n",
        ),
        ("ui/data.bin", payload),
    ]);
    let nomp_path = plugins_dir.join("head-nomp.nomp");
    std::fs::write(&nomp_path, &archive_bytes).expect("write valid nomp");
    std::fs::write(vault_dir.join("doc.pdf"), b"%PDF-1.7\n0123456789").expect("write vault pdf");

    let state = AppState::new(RuntimeMode::LocalVault);
    state
        .core()
        .configure_core_plugins_dir(&plugins_dir)
        .expect("load nomp core plugin");
    let _ = state
        .core()
        .open_vault(vault_dir.to_str().expect("utf8 path"), false)
        .expect("open vault");

    // Corrupt ui/data.bin payload byte on disk AFTER loading (Central Directory stays valid,
    // so GET fails CRC check while metadata-only HEAD and 416 must still succeed without reading!).
    let payload_offset = archive_bytes
        .windows(payload.len())
        .position(|window| window == payload)
        .expect("locate stored payload in archive");
    archive_bytes[payload_offset] ^= 0xFF;
    std::fs::write(&nomp_path, &archive_bytes).expect("write corrupted payload nomp");

    let get_corrupt = build_plugin_protocol_http_response(
        &state,
        &HttpMethod::GET,
        "/plugins/head-nomp/ui/data.bin",
        Some("tauri://localhost"),
        None,
        None,
    );
    assert_eq!(
        get_corrupt.status().as_u16(),
        500,
        "GET must read and fail CRC verification on corrupted archive entry"
    );

    let head_ok = build_plugin_protocol_http_response(
        &state,
        &HttpMethod::HEAD,
        "/plugins/head-nomp/ui/data.bin",
        Some("tauri://localhost"),
        None,
        None,
    );
    assert_eq!(
        head_ok.status().as_u16(),
        200,
        "HEAD must short-circuit via Central Directory metadata without reading body"
    );
    assert_eq!(head_ok.body().as_slice(), b"");
    assert_eq!(
        head_ok
            .headers()
            .get("Content-Length")
            .and_then(|value| value.to_str().ok()),
        Some(payload.len().to_string().as_str())
    );

    let head_partial = build_plugin_protocol_http_response(
        &state,
        &HttpMethod::HEAD,
        "/plugins/head-nomp/ui/data.bin",
        Some("tauri://localhost"),
        None,
        Some("bytes=0-9"),
    );
    assert_eq!(head_partial.status().as_u16(), 206);
    assert_eq!(head_partial.body().as_slice(), b"");
    assert_eq!(
        head_partial
            .headers()
            .get("Content-Length")
            .and_then(|value| value.to_str().ok()),
        Some("10")
    );
    assert_eq!(
        head_partial
            .headers()
            .get("Content-Range")
            .and_then(|value| value.to_str().ok()),
        Some(format!("bytes 0-9/{}", payload.len()).as_str())
    );

    let invalid_range = build_plugin_protocol_http_response(
        &state,
        &HttpMethod::GET,
        "/plugins/head-nomp/ui/data.bin",
        Some("tauri://localhost"),
        None,
        Some("bytes=999-1000"),
    );
    assert_eq!(
        invalid_range.status().as_u16(),
        416,
        "416 must short-circuit before decompressing or reading entry payload"
    );
    assert_eq!(
        invalid_range
            .headers()
            .get("Content-Range")
            .and_then(|value| value.to_str().ok()),
        Some(format!("bytes */{}", payload.len()).as_str())
    );

    // HEAD on /vault/* must return exact Content-Length with empty body.
    let vault_head = build_plugin_protocol_http_response(
        &state,
        &HttpMethod::HEAD,
        "/vault/doc.pdf",
        Some("tauri://localhost"),
        None,
        None,
    );
    assert_eq!(vault_head.status().as_u16(), 200);
    assert_eq!(vault_head.body().as_slice(), b"");
    assert_eq!(
        vault_head
            .headers()
            .get("Content-Length")
            .and_then(|value| value.to_str().ok()),
        Some("19")
    );

    let _ = std::fs::remove_dir_all(&temp_dir);
}

#[test]
fn preflight_helper_restricts_vault_routes_to_tauri_webview_origins_only() {
    let vault_from_plugin = build_plugin_protocol_preflight_response(
        "/vault/docs/report.pdf",
        Some("stratomicon-plugin://localhost"),
    );
    assert_eq!(vault_from_plugin.status().as_u16(), 204);
    assert!(
        vault_from_plugin
            .headers()
            .get("Access-Control-Allow-Origin")
            .is_none(),
        "/vault/* OPTIONS preflight must NOT allow stratomicon-plugin:// origins"
    );

    let vault_from_webview = build_plugin_protocol_preflight_response(
        "/vault/docs/report.pdf",
        Some("tauri://localhost"),
    );
    assert_eq!(vault_from_webview.status().as_u16(), 204);
    assert_eq!(
        vault_from_webview
            .headers()
            .get("Access-Control-Allow-Origin")
            .and_then(|value| value.to_str().ok()),
        Some("tauri://localhost")
    );

    let plugin_from_plugin = build_plugin_protocol_preflight_response(
        "/plugins/app-pdf/ui/app-pdf.js",
        Some("stratomicon-plugin://localhost"),
    );
    assert_eq!(plugin_from_plugin.status().as_u16(), 204);
    assert_eq!(
        plugin_from_plugin
            .headers()
            .get("Access-Control-Allow-Origin")
            .and_then(|value| value.to_str().ok()),
        Some("stratomicon-plugin://localhost")
    );
}

#[test]
fn protocol_head_invalid_routes_return_http_400_with_empty_body() {
    let state = AppState::new(RuntimeMode::LocalVault);
    for invalid_uri in ["/vault/../escape", "/unknown", "/plugins/../ui/a.js"] {
        let response = build_plugin_protocol_http_response(
            &state,
            &HttpMethod::HEAD,
            invalid_uri,
            Some("tauri://localhost"),
            None,
            None,
        );
        assert_eq!(
            response.status().as_u16(),
            400,
            "HEAD `{invalid_uri}` must return HTTP 400"
        );
        assert!(
            response.body().is_empty(),
            "HEAD `{invalid_uri}` must return empty body per RFC 9110 Section 9.3.2"
        );
    }
}

#[test]
fn protocol_preflight_allows_if_range_header_per_rfc9110() {
    let preflight = build_plugin_protocol_preflight_response(
        "/plugins/app-pdf/ui/app-pdf.js",
        Some("tauri://localhost"),
    );
    let allow_headers = preflight
        .headers()
        .get("Access-Control-Allow-Headers")
        .and_then(|value| value.to_str().ok())
        .unwrap_or("");
    assert!(
        allow_headers
            .split(',')
            .any(|header| header.trim().eq_ignore_ascii_case("If-Range")),
        "CORS preflight must allow If-Range header, got `{allow_headers}`"
    );

    let mut duplicate_origin_headers = HeaderMap::new();
    duplicate_origin_headers.append(ORIGIN, HeaderValue::from_static("tauri://localhost"));
    duplicate_origin_headers.append(ORIGIN, HeaderValue::from_static("https://evil.example"));
    let duplicate_preflight = build_plugin_protocol_preflight_response_from_headers(
        "/plugins/app-pdf/ui/app-pdf.js",
        &duplicate_origin_headers,
    );
    assert_eq!(duplicate_preflight.status().as_u16(), 204);
    assert!(
        duplicate_preflight
            .headers()
            .get("Access-Control-Allow-Origin")
            .is_none(),
        "duplicate Origin headers must not receive Access-Control-Allow-Origin"
    );
}

#[test]
fn protocol_plugin_asset_enforces_rfc9110_if_range_on_get_and_head() {
    let core_plugins = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("..")
        .join("..")
        .join("plugins")
        .join("core");
    let state = AppState::new(RuntimeMode::LocalVault);
    state
        .core()
        .configure_core_plugins_dir(&core_plugins)
        .expect("core plugins must load");

    let initial_headers = HeaderMap::new();
    let full = build_plugin_protocol_http_response_from_headers(
        &state,
        &HttpMethod::GET,
        "/plugins/app-pdf/ui/app-pdf.js",
        &initial_headers,
    );
    assert_eq!(full.status().as_u16(), 200);
    let full_body = full.body().clone();
    let total_length = full_body.len();
    assert!(total_length > 32);
    let etag = full
        .headers()
        .get("ETag")
        .and_then(|value| value.to_str().ok())
        .expect("plugin asset must emit strong ETag")
        .to_owned();
    assert!(etag.starts_with('"') && etag.ends_with('"'));

    // 1. Matching strong If-Range (with RFC 9110 OWS) permits 206 Partial Content on GET and HEAD.
    let mut matching_headers = HeaderMap::new();
    matching_headers.insert(
        IF_RANGE,
        HeaderValue::from_str(&format!(" \t{etag}\t ")).expect("valid strong If-Range"),
    );
    matching_headers.insert(RANGE, HeaderValue::from_static("bytes=0-15"));
    let matching_get = build_plugin_protocol_http_response_from_headers(
        &state,
        &HttpMethod::GET,
        "/plugins/app-pdf/ui/app-pdf.js",
        &matching_headers,
    );
    assert_eq!(matching_get.status().as_u16(), 206);
    assert_eq!(matching_get.body().as_slice(), &full_body[0..=15]);

    let matching_head = build_plugin_protocol_http_response_from_headers(
        &state,
        &HttpMethod::HEAD,
        "/plugins/app-pdf/ui/app-pdf.js",
        &matching_headers,
    );
    assert_eq!(matching_head.status().as_u16(), 206);
    assert_eq!(matching_head.body().as_slice(), b"");
    assert_eq!(
        matching_head
            .headers()
            .get("Content-Length")
            .and_then(|value| value.to_str().ok()),
        Some("16")
    );

    // 2. Matching strong If-Range with unsatisfiable Range still returns 416.
    let mut matching_unsatisfiable = HeaderMap::new();
    matching_unsatisfiable.insert(IF_RANGE, HeaderValue::from_str(&etag).expect("valid ETag"));
    matching_unsatisfiable.insert(
        RANGE,
        HeaderValue::from_str(&format!(
            "bytes={}-{}",
            total_length + 10,
            total_length + 20
        ))
        .expect("valid range"),
    );
    let response_416 = build_plugin_protocol_http_response_from_headers(
        &state,
        &HttpMethod::GET,
        "/plugins/app-pdf/ui/app-pdf.js",
        &matching_unsatisfiable,
    );
    assert_eq!(response_416.status().as_u16(), 416);

    // 3. Stale, weak, HTTP-date, malformed, oversized, or duplicate If-Range MUST suppress Range
    // and return 200 OK full content (never 206 or 416).
    let weak_current = format!("W/{etag}");
    let oversized_tag = format!("\"{}\"", "a".repeat(MAX_IF_RANGE_HEADER_BYTES));
    let rejecting_values = [
        "\"00000000000000000000000000000000\"",
        weak_current.as_str(),
        "Wed, 21 Oct 2026 07:28:00 GMT",
        "*",
        "",
        "   ",
        "unquoted-etag",
        oversized_tag.as_str(),
    ];
    for candidate in rejecting_values {
        for range_value in [
            "bytes=0-15".to_owned(),
            format!("bytes={}-{}", total_length + 10, total_length + 20),
        ] {
            let mut headers = HeaderMap::new();
            headers.insert(
                IF_RANGE,
                HeaderValue::from_str(candidate).expect("valid header bytes"),
            );
            headers.insert(
                RANGE,
                HeaderValue::from_str(&range_value).expect("valid range header"),
            );

            let get_response = build_plugin_protocol_http_response_from_headers(
                &state,
                &HttpMethod::GET,
                "/plugins/app-pdf/ui/app-pdf.js",
                &headers,
            );
            assert_eq!(
                get_response.status().as_u16(),
                200,
                "GET must ignore Range and return 200 OK for If-Range `{candidate}` with `{range_value}`"
            );
            assert_eq!(get_response.body().as_slice(), full_body.as_slice());

            let head_response = build_plugin_protocol_http_response_from_headers(
                &state,
                &HttpMethod::HEAD,
                "/plugins/app-pdf/ui/app-pdf.js",
                &headers,
            );
            assert_eq!(
                head_response.status().as_u16(),
                200,
                "HEAD must ignore Range and return 200 OK for If-Range `{candidate}` with `{range_value}`"
            );
            assert_eq!(head_response.body().as_slice(), b"");
            assert_eq!(
                head_response
                    .headers()
                    .get("Content-Length")
                    .and_then(|value| value.to_str().ok()),
                Some(total_length.to_string().as_str())
            );
        }
    }

    let mut duplicate_if_range = HeaderMap::new();
    duplicate_if_range.append(IF_RANGE, HeaderValue::from_str(&etag).expect("valid ETag"));
    duplicate_if_range.append(IF_RANGE, HeaderValue::from_str(&etag).expect("valid ETag"));
    duplicate_if_range.insert(RANGE, HeaderValue::from_static("bytes=0-15"));
    let duplicate_response = build_plugin_protocol_http_response_from_headers(
        &state,
        &HttpMethod::GET,
        "/plugins/app-pdf/ui/app-pdf.js",
        &duplicate_if_range,
    );
    assert_eq!(
        duplicate_response.status().as_u16(),
        200,
        "duplicate If-Range headers must suppress Range and return 200 OK"
    );
    assert_eq!(duplicate_response.body().as_slice(), full_body.as_slice());

    // 4. If-None-Match takes precedence over If-Range / Range per RFC 9110 Section 13.2.2.
    let mut precedence_headers = HeaderMap::new();
    precedence_headers.insert(IF_NONE_MATCH, HeaderValue::from_str(&etag).expect("ETag"));
    precedence_headers.insert(
        IF_RANGE,
        HeaderValue::from_static("\"00000000000000000000000000000000\""),
    );
    precedence_headers.insert(RANGE, HeaderValue::from_static("bytes=0-15"));
    let not_modified = build_plugin_protocol_http_response_from_headers(
        &state,
        &HttpMethod::GET,
        "/plugins/app-pdf/ui/app-pdf.js",
        &precedence_headers,
    );
    assert_eq!(not_modified.status().as_u16(), 304);
    assert_eq!(not_modified.body().as_slice(), b"");
}

#[test]
fn protocol_vault_file_ignores_range_whenever_if_range_is_present() {
    let vault_dir = unique_temp_dir("if-range-vault");
    let _ = std::fs::remove_dir_all(&vault_dir);
    std::fs::create_dir_all(&vault_dir).expect("create vault dir");
    let payload = b"%PDF-1.7\n0123456789ABCDEF";
    std::fs::write(vault_dir.join("sample.pdf"), payload).expect("write vault pdf");

    let state = AppState::new(RuntimeMode::LocalVault);
    let _ = state
        .core()
        .open_vault(vault_dir.to_str().expect("utf8 path"), false)
        .expect("open vault");

    let initial = build_plugin_protocol_http_response_from_headers(
        &state,
        &HttpMethod::GET,
        "/vault/sample.pdf",
        &HeaderMap::new(),
    );
    assert_eq!(initial.status().as_u16(), 200);
    let weak_etag = initial
        .headers()
        .get("ETag")
        .and_then(|value| value.to_str().ok())
        .expect("vault file must emit weak ETag")
        .to_owned();
    assert!(weak_etag.starts_with("W/\""));
    let stripped_strong = weak_etag
        .strip_prefix("W/")
        .expect("weak ETag carries W/ prefix");

    // Vault files emit weak ETags and Last-Modified; weak/quoted ETags, stale dates, empty
    // If-Range values, and fresh (<1s) files must fail strong comparison per RFC 9110 Sec 13.1.5
    // and suppress Range.
    for if_range_value in [
        weak_etag.as_str(),
        stripped_strong,
        "\"00000000000000000000000000000000\"",
        "Wed, 21 Oct 2026 07:28:00 GMT",
        "",
    ] {
        for range_value in ["bytes=0-7", "bytes=100-200"] {
            let mut headers = HeaderMap::new();
            headers.insert(ORIGIN, HeaderValue::from_static("tauri://localhost"));
            headers.insert(
                IF_RANGE,
                HeaderValue::from_str(if_range_value).expect("valid If-Range header"),
            );
            headers.insert(
                RANGE,
                HeaderValue::from_str(range_value).expect("valid Range header"),
            );

            let get_response = build_plugin_protocol_http_response_from_headers(
                &state,
                &HttpMethod::GET,
                "/vault/sample.pdf",
                &headers,
            );
            assert_eq!(
                get_response.status().as_u16(),
                200,
                "GET /vault/* with If-Range `{if_range_value}` and `{range_value}` must return 200 OK"
            );
            assert_eq!(get_response.body().as_slice(), payload);

            let head_response = build_plugin_protocol_http_response_from_headers(
                &state,
                &HttpMethod::HEAD,
                "/vault/sample.pdf",
                &headers,
            );
            assert_eq!(
                head_response.status().as_u16(),
                200,
                "HEAD /vault/* with If-Range `{if_range_value}` and `{range_value}` must return 200 OK"
            );
            assert_eq!(head_response.body().as_slice(), b"");
            assert_eq!(
                head_response
                    .headers()
                    .get("Content-Length")
                    .and_then(|value| value.to_str().ok()),
                Some(payload.len().to_string().as_str())
            );
        }
    }

    let _ = std::fs::remove_dir_all(&vault_dir);
}

#[test]
fn protocol_combines_multiple_if_none_match_and_ignores_duplicate_range_or_origin() {
    let vault_dir = unique_temp_dir("multi-headers");
    let _ = std::fs::remove_dir_all(&vault_dir);
    std::fs::create_dir_all(&vault_dir).expect("create vault dir");
    let vault_payload = b"%PDF-1.7\n0123456789ABCDEF";
    std::fs::write(vault_dir.join("sample.pdf"), vault_payload).expect("write vault pdf");

    let core_plugins = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("..")
        .join("..")
        .join("plugins")
        .join("core");
    let state = AppState::new(RuntimeMode::LocalVault);
    state
        .core()
        .configure_core_plugins_dir(&core_plugins)
        .expect("core plugins must load");
    let _ = state
        .core()
        .open_vault(vault_dir.to_str().expect("utf8 path"), false)
        .expect("open vault");

    let plugin_full = build_plugin_protocol_http_response_from_headers(
        &state,
        &HttpMethod::GET,
        "/plugins/app-pdf/ui/app-pdf.js",
        &HeaderMap::new(),
    );
    let plugin_etag = plugin_full
        .headers()
        .get("ETag")
        .and_then(|value| value.to_str().ok())
        .expect("plugin ETag")
        .to_owned();
    let vault_full = build_plugin_protocol_http_response_from_headers(
        &state,
        &HttpMethod::GET,
        "/vault/sample.pdf",
        &HeaderMap::new(),
    );
    let vault_etag = vault_full
        .headers()
        .get("ETag")
        .and_then(|value| value.to_str().ok())
        .expect("vault ETag")
        .to_owned();

    // 1. Multiple If-None-Match header lines combine per RFC 9110 Section 5.3.
    for (uri_path, current_etag) in [
        ("/plugins/app-pdf/ui/app-pdf.js", plugin_etag.as_str()),
        ("/vault/sample.pdf", vault_etag.as_str()),
    ] {
        let mut headers = HeaderMap::new();
        headers.append(IF_NONE_MATCH, HeaderValue::from_static("\"stale-first\""));
        headers.append(IF_NONE_MATCH, HeaderValue::from_static("   "));
        headers.append(
            IF_NONE_MATCH,
            HeaderValue::from_str(current_etag).expect("valid ETag"),
        );
        let response = build_plugin_protocol_http_response_from_headers(
            &state,
            &HttpMethod::GET,
            uri_path,
            &headers,
        );
        assert_eq!(
            response.status().as_u16(),
            304,
            "combined multi-line If-None-Match must return 304 for `{uri_path}`"
        );
        assert_eq!(response.body().as_slice(), b"");
    }

    // 2. Exceeding MAX_IF_NONE_MATCH_HEADER_VALUES falls back safely to 200 OK.
    let mut excess_headers = HeaderMap::new();
    for _ in 0..MAX_IF_NONE_MATCH_HEADER_VALUES {
        excess_headers.append(IF_NONE_MATCH, HeaderValue::from_static("\"stale\""));
    }
    excess_headers.append(
        IF_NONE_MATCH,
        HeaderValue::from_str(&plugin_etag).expect("valid ETag"),
    );
    let excess_response = build_plugin_protocol_http_response_from_headers(
        &state,
        &HttpMethod::GET,
        "/plugins/app-pdf/ui/app-pdf.js",
        &excess_headers,
    );
    assert_eq!(excess_response.status().as_u16(), 200);

    // 2b. Exceeding MAX_IF_NONE_MATCH_BYTES across combined lines falls back safely to 200 OK.
    let mut oversized_if_none_match = HeaderMap::new();
    let long_stale = format!("\"{}\"", "x".repeat(MAX_IF_NONE_MATCH_BYTES));
    oversized_if_none_match.append(
        IF_NONE_MATCH,
        HeaderValue::from_str(&long_stale).expect("valid long ETag"),
    );
    oversized_if_none_match.append(
        IF_NONE_MATCH,
        HeaderValue::from_str(&plugin_etag).expect("valid ETag"),
    );
    let oversized_if_none_match_response = build_plugin_protocol_http_response_from_headers(
        &state,
        &HttpMethod::GET,
        "/plugins/app-pdf/ui/app-pdf.js",
        &oversized_if_none_match,
    );
    assert_eq!(oversized_if_none_match_response.status().as_u16(), 200);

    // 3. Duplicate Range headers and oversized Range headers must be ignored (200 OK full content).
    for (uri_path, expected_body) in [
        (
            "/plugins/app-pdf/ui/app-pdf.js",
            plugin_full.body().as_slice(),
        ),
        ("/vault/sample.pdf", vault_payload.as_slice()),
    ] {
        let mut duplicate_range = HeaderMap::new();
        duplicate_range.append(RANGE, HeaderValue::from_static("bytes=0-3"));
        duplicate_range.append(RANGE, HeaderValue::from_static("bytes=4-7"));
        let response = build_plugin_protocol_http_response_from_headers(
            &state,
            &HttpMethod::GET,
            uri_path,
            &duplicate_range,
        );
        assert_eq!(
            response.status().as_u16(),
            200,
            "duplicate Range headers must fall back to 200 OK for `{uri_path}`"
        );
        assert_eq!(response.body().as_slice(), expected_body);

        let oversized_range_value = format!("bytes=0-{}", "9".repeat(MAX_RANGE_HEADER_BYTES));
        let mut oversized_range = HeaderMap::new();
        oversized_range.insert(
            RANGE,
            HeaderValue::from_str(&oversized_range_value).expect("valid header"),
        );
        let oversized_response = build_plugin_protocol_http_response_from_headers(
            &state,
            &HttpMethod::GET,
            uri_path,
            &oversized_range,
        );
        assert_eq!(
            oversized_response.status().as_u16(),
            200,
            "oversized Range header must fall back to 200 OK for `{uri_path}`"
        );
        assert_eq!(oversized_response.body().as_slice(), expected_body);
    }

    // 4. Duplicate Origin headers on GET must omit Access-Control-Allow-Origin.
    let mut duplicate_origin = HeaderMap::new();
    duplicate_origin.append(ORIGIN, HeaderValue::from_static("tauri://localhost"));
    duplicate_origin.append(ORIGIN, HeaderValue::from_static("https://evil.example"));
    let origin_response = build_plugin_protocol_http_response_from_headers(
        &state,
        &HttpMethod::GET,
        "/vault/sample.pdf",
        &duplicate_origin,
    );
    assert_eq!(origin_response.status().as_u16(), 200);
    assert!(
        origin_response
            .headers()
            .get("Access-Control-Allow-Origin")
            .is_none(),
        "duplicate Origin headers on GET must omit Access-Control-Allow-Origin"
    );

    let _ = std::fs::remove_dir_all(&vault_dir);
}

#[test]
fn protocol_sandbox_route_serves_static_loader_with_exact_csp_sha256_and_strict_isolation() {
    assert_eq!(
        parse_protocol_route("/sandbox"),
        Ok(PluginProtocolRoute::SandboxHost)
    );
    assert_eq!(
        parse_protocol_route("/sandbox?v=1"),
        Ok(PluginProtocolRoute::SandboxHost)
    );
    assert_eq!(
        parse_protocol_route("/sandbox#nonce=0123456789abcdef0123456789abcdef"),
        Ok(PluginProtocolRoute::SandboxHost)
    );
    for invalid_sandbox_uri in [
        "/sandbox/",
        "/sandbox/extra",
        "/sandbox/..",
        "//sandbox",
        "/%73andbox",
    ] {
        assert!(
            parse_protocol_route(invalid_sandbox_uri).is_err(),
            "expected route rejection for `{invalid_sandbox_uri}`"
        );
    }

    let state = AppState::new(RuntimeMode::LocalVault);
    let get_response = build_plugin_protocol_http_response(
        &state,
        &HttpMethod::GET,
        "/sandbox",
        Some("tauri://localhost"),
        None,
        None,
    );
    assert_eq!(get_response.status().as_u16(), 200);
    assert_eq!(
        get_response
            .headers()
            .get("Content-Type")
            .and_then(|value| value.to_str().ok()),
        Some("text/html; charset=utf-8")
    );
    assert_eq!(
        get_response
            .headers()
            .get("Cache-Control")
            .and_then(|value| value.to_str().ok()),
        Some("no-store")
    );
    assert_eq!(
        get_response
            .headers()
            .get("X-Content-Type-Options")
            .and_then(|value| value.to_str().ok()),
        Some("nosniff")
    );
    assert_eq!(
        get_response
            .headers()
            .get("Referrer-Policy")
            .and_then(|value| value.to_str().ok()),
        Some("no-referrer")
    );
    assert!(
        get_response
            .headers()
            .get("Access-Control-Allow-Origin")
            .is_none(),
        "/sandbox GET must never emit Access-Control-Allow-Origin"
    );

    let html_body = std::str::from_utf8(get_response.body()).expect("sandbox loader must be UTF-8");
    assert_eq!(
        get_response
            .headers()
            .get("Content-Length")
            .and_then(|value| value.to_str().ok()),
        Some(html_body.len().to_string().as_str())
    );
    assert!(
        html_body.contains("<div id=\"plugin-root\"></div>"),
        "sandbox loader must include #plugin-root container"
    );
    assert!(
        html_body.contains("sandbox:loader-ready") && html_body.contains("host:bootstrap"),
        "sandbox loader must implement two-stage loader handshake"
    );
    assert!(
        html_body.contains("contextmenu") && html_body.contains("preventDefault"),
        "sandbox loader must suppress unhandled native contextmenu events during pre-bootstrap"
    );

    let script_start = html_body
        .find("<script>")
        .expect("sandbox loader must contain inline <script>");
    let script_body_start = script_start + "<script>".len();
    let script_end = html_body[script_body_start..]
        .find("</script>")
        .map(|offset| script_body_start + offset)
        .expect("sandbox loader must close </script>");
    assert_eq!(
        html_body.matches("<script>").count(),
        1,
        "sandbox loader must contain exactly one inline script element"
    );
    let inline_script = &html_body[script_body_start..script_end];
    let expected_sha256 = encode_base64(&sha256_bytes(inline_script.as_bytes()));
    let expected_csp = format!(
        "default-src 'none'; script-src 'sha256-{expected_sha256}' blob:; style-src 'unsafe-inline' blob:; img-src data: blob:; font-src data:; media-src 'none'; connect-src 'none'; object-src 'none'; frame-src 'none'; child-src 'none'; worker-src 'none'; base-uri 'none'; form-action 'none'"
    );
    assert_eq!(
        get_response
            .headers()
            .get("Content-Security-Policy")
            .and_then(|value| value.to_str().ok()),
        Some(expected_csp.as_str()),
        "sandbox loader CSP must match exact inline script SHA-256 digest"
    );

    // HEAD /sandbox returns 200 with empty body and identical security headers.
    let head_response = build_plugin_protocol_http_response(
        &state,
        &HttpMethod::HEAD,
        "/sandbox",
        Some("stratomicon-plugin://localhost"),
        None,
        None,
    );
    assert_eq!(head_response.status().as_u16(), 200);
    assert_eq!(head_response.body().as_slice(), b"");
    assert!(
        head_response
            .headers()
            .get("Access-Control-Allow-Origin")
            .is_none(),
        "/sandbox HEAD must never emit Access-Control-Allow-Origin"
    );
    for header_name in [
        "Content-Type",
        "Content-Length",
        "Content-Security-Policy",
        "Cache-Control",
        "X-Content-Type-Options",
        "Referrer-Policy",
    ] {
        assert_eq!(
            head_response.headers().get(header_name),
            get_response.headers().get(header_name),
            "HEAD /sandbox header `{header_name}` must match GET /sandbox"
        );
    }

    // Non-GET/HEAD methods (including POST and OPTIONS) are rejected with 405 and zero CORS.
    for rejected_method in [
        HttpMethod::POST,
        HttpMethod::PUT,
        HttpMethod::DELETE,
        HttpMethod::OPTIONS,
    ] {
        for origin in [
            Some("tauri://localhost"),
            Some("stratomicon-plugin://localhost"),
            None,
        ] {
            let rejected = build_plugin_protocol_http_response(
                &state,
                &rejected_method,
                "/sandbox",
                origin,
                None,
                None,
            );
            assert_eq!(
                rejected.status().as_u16(),
                405,
                "{rejected_method} /sandbox must return 405 Method Not Allowed"
            );
            assert_eq!(
                rejected
                    .headers()
                    .get("Allow")
                    .and_then(|value| value.to_str().ok()),
                Some("GET, HEAD")
            );
            assert!(
                rejected
                    .headers()
                    .get("Access-Control-Allow-Origin")
                    .is_none(),
                "{rejected_method} /sandbox must never emit Access-Control-Allow-Origin"
            );
        }
    }

    let preflight = build_plugin_protocol_preflight_response("/sandbox", Some("tauri://localhost"));
    assert_eq!(preflight.status().as_u16(), 405);
    assert_eq!(
        preflight
            .headers()
            .get("Allow")
            .and_then(|value| value.to_str().ok()),
        Some("GET, HEAD")
    );
    assert!(preflight
        .headers()
        .get("Access-Control-Allow-Origin")
        .is_none());

    // Fast-path helper handles exact /sandbox directly and returns None for all other routes.
    let fast_get = try_build_sandbox_host_protocol_response(&HttpMethod::GET, "/sandbox")
        .expect("fast-path must handle /sandbox");
    assert_eq!(fast_get.status().as_u16(), 200);
    assert_eq!(fast_get.body(), get_response.body());
    let fast_options = try_build_sandbox_host_protocol_response(&HttpMethod::OPTIONS, "/sandbox")
        .expect("fast-path must handle OPTIONS /sandbox");
    assert_eq!(fast_options.status().as_u16(), 405);
    assert!(try_build_sandbox_host_protocol_response(
        &HttpMethod::GET,
        "/plugins/app-pdf/ui/app-pdf.js"
    )
    .is_none());
    assert!(try_build_sandbox_host_protocol_response(&HttpMethod::GET, "/sandbox/extra").is_none());

    // Trailing segments on /sandbox fail with 400 (and empty body on HEAD).
    for bad_path in ["/sandbox/extra", "/sandbox/"] {
        let bad_get = build_plugin_protocol_http_response(
            &state,
            &HttpMethod::GET,
            bad_path,
            Some("tauri://localhost"),
            None,
            None,
        );
        assert_eq!(bad_get.status().as_u16(), 400);

        let bad_head = build_plugin_protocol_http_response(
            &state,
            &HttpMethod::HEAD,
            bad_path,
            Some("tauri://localhost"),
            None,
            None,
        );
        assert_eq!(bad_head.status().as_u16(), 400);
        assert_eq!(bad_head.body().as_slice(), b"");
    }
}

#[cfg(not(target_os = "android"))]
#[test]
fn protocol_system_file_route_serves_grants_with_no_store_svg_sandbox_csp_and_strict_cors() {
    use crate::core_plugins::build_core_plugin_whitelist;
    use crate::dto::ResolvedSystemFileOpenDto;

    let root = unique_temp_dir("system-file-route");
    let vault_dir = root.join("vault");
    let external_dir = root.join("external");
    let plugin_dir = vault_dir
        .join(".stratomicon")
        .join("plugins")
        .join("files-host");
    std::fs::create_dir_all(plugin_dir.join("ui")).expect("create plugin dir");
    std::fs::create_dir_all(&external_dir).expect("create external dir");
    std::fs::write(
        plugin_dir.join("plugin.nom"),
        "NOM 1.0.0\n\nplugin 7fIlEsPr01 2026-12-27T00:00:00Z {\n    plugin_spec 0.5.0\n    id files-host\n    name \"Files Host\"\n    version 0.1.0\n    origin external\n    permissions system_fs:read\n}\n",
    )
    .expect("write plugin.nom");

    let svg_payload = b"<svg xmlns=\"http://www.w3.org/2000/svg\"><script>alert(1)</script></svg>";
    let svg_path = external_dir.join("vector.svg");
    std::fs::write(&svg_path, svg_payload).expect("write svg");

    let core_plugins_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../..")
        .join("plugins")
        .join("core");
    let state = AppState::new(RuntimeMode::LocalVault);
    let _ = state
        .core()
        .configure_settings_path(&root.join(stratomicon_core::LOCAL_SETTINGS_FILE_NAME))
        .expect("configure settings");
    let _ = state
        .core()
        .configure_core_plugins_dir_verified(
            &core_plugins_dir,
            &build_core_plugin_whitelist().expect("core plugin whitelist"),
            &[],
        )
        .expect("load core plugins");
    let _ = state
        .core()
        .open_vault(vault_dir.to_str().expect("utf8 vault"), false)
        .expect("open vault");
    let _ = state
        .set_allow_external_plugins(true)
        .expect("allow external");
    let _ = state
        .set_plugin_host_permissions("files-host", &["system_fs:read".to_owned()])
        .expect("approve system_fs:read");

    let token = match state
        .plugin_resolve_system_file_open(
            "files-host",
            svg_path.to_str().expect("utf8 svg"),
            None,
            None,
        )
        .expect("resolve svg")
    {
        ResolvedSystemFileOpenDto::PluginHandled { grant_token, .. } => Some(grant_token),
        _ => None,
    }
    .expect("expected PluginHandled for svg");
    let uri = format!("/system-file/{token}");
    assert_eq!(
        parse_protocol_route(&uri),
        Ok(PluginProtocolRoute::SystemFile {
            token: token.clone(),
        })
    );
    for malformed in [
        "/system-file/short",
        "/system-file/../secret",
        "/system-file/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/extra",
    ] {
        assert!(parse_protocol_route(malformed).is_err());
    }

    // Trusted Tauri WebView origin receives bytes, Cache-Control: no-store, SVG sandbox CSP, and ETag.
    let get_response = build_plugin_protocol_http_response(
        &state,
        &HttpMethod::GET,
        &uri,
        Some("tauri://localhost"),
        None,
        None,
    );
    assert_eq!(get_response.status().as_u16(), 200);
    assert_eq!(get_response.body().as_slice(), svg_payload);
    assert_eq!(
        get_response
            .headers()
            .get("Content-Type")
            .and_then(|v| v.to_str().ok()),
        Some("image/svg+xml")
    );
    assert_eq!(
        get_response
            .headers()
            .get("Cache-Control")
            .and_then(|v| v.to_str().ok()),
        Some("no-store")
    );
    assert_eq!(
        get_response
            .headers()
            .get("Content-Security-Policy")
            .and_then(|v| v.to_str().ok()),
        Some(ACTIVE_DOCUMENT_SANDBOX_CSP)
    );
    assert_eq!(
        get_response
            .headers()
            .get("Access-Control-Allow-Origin")
            .and_then(|v| v.to_str().ok()),
        Some("tauri://localhost")
    );
    let etag = get_response
        .headers()
        .get("ETag")
        .and_then(|v| v.to_str().ok())
        .expect("ETag present")
        .to_owned();

    // Untrusted and plugin-protocol origins must never receive CORS headers on /system-file/*.
    for blocked_origin in [
        "stratomicon-plugin://localhost",
        "https://evil.example",
        "null",
    ] {
        let resp = build_plugin_protocol_http_response(
            &state,
            &HttpMethod::GET,
            &uri,
            Some(blocked_origin),
            None,
            None,
        );
        assert!(
            resp.headers().get("Access-Control-Allow-Origin").is_none(),
            "/system-file/* must not emit ACAO for {blocked_origin}"
        );
    }

    // HEAD, 304 Not Modified, and 206 Partial Content work cleanly.
    let head_resp = build_plugin_protocol_http_response(
        &state,
        &HttpMethod::HEAD,
        &uri,
        Some("tauri://localhost"),
        None,
        None,
    );
    assert_eq!(head_resp.status().as_u16(), 200);
    assert_eq!(head_resp.body().as_slice(), b"");

    let not_modified = build_plugin_protocol_http_response(
        &state,
        &HttpMethod::GET,
        &uri,
        Some("tauri://localhost"),
        Some(&etag),
        None,
    );
    assert_eq!(not_modified.status().as_u16(), 304);

    let partial = build_plugin_protocol_http_response(
        &state,
        &HttpMethod::GET,
        &uri,
        Some("tauri://localhost"),
        None,
        Some("bytes=0-3"),
    );
    assert_eq!(partial.status().as_u16(), 206);
    assert_eq!(partial.body().as_slice(), b"<svg");

    // Revoking the grant returns 404 immediately.
    assert!(state.revoke_system_file_grant(&token).expect("revoke"));
    let after_revoke = build_plugin_protocol_http_response(
        &state,
        &HttpMethod::GET,
        &uri,
        Some("tauri://localhost"),
        None,
        None,
    );
    assert_eq!(after_revoke.status().as_u16(), 404);

    let _ = std::fs::remove_dir_all(&root);
}

#[test]
fn plugin_protocol_parses_vault_and_system_thumbnail_routes_with_webview_only_cors() {
    assert_eq!(
        parse_protocol_route("/thumb/vault/md/assets/my%20photo.png"),
        Ok(PluginProtocolRoute::VaultThumbnail {
            bucket: "md".to_owned(),
            relative_path: "assets/my photo.png".to_owned(),
        })
    );
    assert!(parse_protocol_route("/thumb/vault/md/../escape.png").is_err());
    assert!(parse_protocol_route("/thumb/system/too-short").is_err());
    let valid_token = "A".repeat(44);
    assert_eq!(
        parse_protocol_route(&format!("/thumb/system/{valid_token}")),
        Ok(PluginProtocolRoute::SystemThumbnail {
            token: valid_token.clone(),
        })
    );

    let vault_route = parse_protocol_route("/thumb/vault/md/assets/a.png");
    let system_route = parse_protocol_route(&format!("/thumb/system/{valid_token}"));
    for route in [&vault_route, &system_route] {
        assert_eq!(
            resolve_allowed_origin_for_route(route, Some("tauri://localhost")),
            Some("tauri://localhost")
        );
        for blocked in [
            Some("stratomicon-plugin://localhost"),
            Some("https://evil.example"),
            Some("null"),
        ] {
            assert_eq!(
                resolve_allowed_origin_for_route(route, blocked),
                None,
                "thumbnail route must reject non-webview CORS origin {blocked:?}"
            );
        }
    }
}

#[test]
fn protocol_downgrades_javascript_mimes_on_untrusted_routes_while_preserving_plugins() {
    let root = unique_temp_dir("js-mime-protocol");
    let vault_dir = root.join("vault");
    let external_dir = root.join("external");
    let plugin_dir = vault_dir
        .join(".stratomicon")
        .join("plugins")
        .join("files-host");
    std::fs::create_dir_all(&plugin_dir).expect("create external plugin dir");
    std::fs::create_dir_all(&external_dir).expect("create external dir");
    std::fs::write(
        plugin_dir.join("plugin.nom"),
        "NOM 1.0.0\n\nplugin 7jSmImEp01 2026-12-30T00:00:00Z {\n    plugin_spec 0.5.0\n    id files-host\n    name \"Files Host\"\n    version 0.1.0\n    origin external\n    permissions system_fs:read\n}\n",
    )
    .expect("write plugin.nom");
    std::fs::write(vault_dir.join("script.js"), b"alert('vault-js');").expect("write script.js");
    std::fs::write(vault_dir.join("module.mjs"), b"export default 1;").expect("write module.mjs");

    let core_plugins_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../..")
        .join("plugins")
        .join("core");
    let state = AppState::new(RuntimeMode::LocalVault);
    let _ = state
        .core()
        .configure_settings_path(&root.join(stratomicon_core::LOCAL_SETTINGS_FILE_NAME))
        .expect("configure settings");
    state
        .core()
        .configure_core_plugins_dir(&core_plugins_dir)
        .expect("load core plugins");
    let _ = state
        .core()
        .open_vault(vault_dir.to_str().expect("utf8 vault"), false)
        .expect("open vault");

    // 1. Untrusted /vault/*.js and /vault/*.mjs must downgrade to text/plain; charset=utf-8 + nosniff.
    for untrusted_uri in ["/vault/script.js", "/vault/module.mjs"] {
        for (method, range) in [
            (HttpMethod::GET, None),
            (HttpMethod::HEAD, None),
            (HttpMethod::GET, Some("bytes=0-3")),
        ] {
            let response = build_plugin_protocol_http_response(
                &state,
                &method,
                untrusted_uri,
                Some("tauri://localhost"),
                None,
                range,
            );
            assert_eq!(
                response
                    .headers()
                    .get("Content-Type")
                    .and_then(|value| value.to_str().ok()),
                Some("text/plain; charset=utf-8"),
                "{method} {untrusted_uri} (range={range:?}) must downgrade JS MIME to text/plain"
            );
            assert_eq!(
                response
                    .headers()
                    .get("X-Content-Type-Options")
                    .and_then(|value| value.to_str().ok()),
                Some("nosniff")
            );
            if method == HttpMethod::HEAD {
                assert_eq!(response.body().as_slice(), b"");
            }
        }
    }

    // 2. Untrusted /system-file/<token> serving .js and .mjs must downgrade to text/plain + nosniff.
    #[cfg(not(target_os = "android"))]
    {
        #[cfg(unix)]
        use std::os::unix::fs::MetadataExt;

        let _ = state
            .set_allow_external_plugins(true)
            .expect("allow external");
        let _ = state
            .set_plugin_host_permissions("files-host", &["system_fs:read".to_owned()])
            .expect("approve system_fs:read");
        let epoch = state
            .core()
            .get_runtime_status()
            .expect("runtime status")
            .vault_epoch;

        for (file_name, content_type) in [
            ("outside.js", "text/javascript; charset=utf-8"),
            ("outside.mjs", "application/javascript"),
        ] {
            let outside_path = external_dir.join(file_name);
            std::fs::write(&outside_path, b"console.log('untrusted');")
                .expect("write outside script");
            let canonical_path = std::fs::canonicalize(&outside_path).expect("canonicalize");
            #[cfg(unix)]
            let meta = std::fs::metadata(&canonical_path).expect("metadata");
            let token = state
                .system_fs_runtime()
                .mint_grant(crate::system_fs::grants::SystemFileGrant {
                    caller_plugin_id: "files-host".to_owned(),
                    canonical_path,
                    content_type,
                    #[cfg(unix)]
                    device: meta.dev(),
                    explicit_siblings: None,
                    file_name: file_name.to_owned(),
                    #[cfg(unix)]
                    inode: meta.ino(),
                    target_plugin_id: "app-pdf".to_owned(),
                    vault_epoch: epoch,
                    window_slot: "viewer".to_owned(),
                })
                .expect("mint system file grant");
            let uri = format!("/system-file/{token}");
            for (method, range) in [
                (HttpMethod::GET, None),
                (HttpMethod::HEAD, None),
                (HttpMethod::GET, Some("bytes=0-3")),
            ] {
                let response = build_plugin_protocol_http_response(
                    &state,
                    &method,
                    &uri,
                    Some("tauri://localhost"),
                    None,
                    range,
                );
                assert_eq!(
                    response
                        .headers()
                        .get("Content-Type")
                        .and_then(|value| value.to_str().ok()),
                    Some("text/plain; charset=utf-8"),
                    "{method} /system-file/* ({file_name}) must downgrade JS MIME to text/plain"
                );
                assert_eq!(
                    response
                        .headers()
                        .get("X-Content-Type-Options")
                        .and_then(|value| value.to_str().ok()),
                    Some("nosniff")
                );
            }
        }
    }

    // 3. Verified /plugins/* ES modules must strictly preserve text/javascript.
    let plugin_js = build_plugin_protocol_http_response(
        &state,
        &HttpMethod::GET,
        "/plugins/app-pdf/ui/app-pdf.js",
        Some("tauri://localhost"),
        None,
        None,
    );
    assert_eq!(plugin_js.status().as_u16(), 200);
    assert_eq!(
        plugin_js
            .headers()
            .get("Content-Type")
            .and_then(|value| value.to_str().ok()),
        Some("text/javascript; charset=utf-8"),
        "/plugins/* JavaScript modules must preserve text/javascript"
    );
    assert_eq!(
        plugin_js
            .headers()
            .get("X-Content-Type-Options")
            .and_then(|value| value.to_str().ok()),
        Some("nosniff")
    );

    let _ = std::fs::remove_dir_all(&root);
}

#[test]
fn protocol_head_vault_thumbnail_serves_metadata_empty_body_and_304_parity() {
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::Arc;

    use stratomicon_core::{OsThumbnailBackend, OsThumbnailOutcome, OsThumbnailRequest};
    use stratomicon_plugin::encode_rgba_to_png;

    struct CountingTestBackend {
        calls: AtomicUsize,
        png: Vec<u8>,
    }

    impl OsThumbnailBackend for CountingTestBackend {
        fn backend_name(&self) -> &'static str {
            "os:test:protocol-head"
        }

        fn generate_thumbnail(
            &self,
            request: &OsThumbnailRequest,
        ) -> Result<OsThumbnailOutcome, stratomicon_core::CoreError> {
            self.calls.fetch_add(1, Ordering::SeqCst);
            std::fs::write(&request.output_path, &self.png)?;
            Ok(OsThumbnailOutcome::Generated {
                provider_id: "os:test:protocol-head".to_owned(),
                source_height: Some(24),
                source_width: Some(32),
            })
        }
    }

    let root = unique_temp_dir("vault-thumb-head-protocol");
    let vault_dir = root.join("vault");
    let cache_dir = root.join("thumb-cache");
    std::fs::create_dir_all(vault_dir.join("assets")).expect("create assets");
    let png_bytes = encode_rgba_to_png(2, 2, &[255_u8; 16]).expect("encode sample png");
    std::fs::write(vault_dir.join("assets/photo.png"), &png_bytes).expect("write photo.png");

    let backend = Arc::new(CountingTestBackend {
        calls: AtomicUsize::new(0),
        png: png_bytes,
    });
    let state = AppState::new(RuntimeMode::LocalVault);
    {
        let mut core = state.core().lock_core().expect("lock core");
        core.set_thumbnail_cache_dir(cache_dir);
        core.set_os_thumbnail_backend(backend.clone());
        core.open_vault(vault_dir.to_str().expect("utf8 vault"), false)
            .expect("open vault");
    }

    // 1. Cold HEAD populates cache and returns metadata with empty body.
    let cold_head = build_plugin_protocol_http_response(
        &state,
        &HttpMethod::HEAD,
        "/thumb/vault/md/assets/photo.png",
        Some("tauri://localhost"),
        None,
        None,
    );
    assert_eq!(cold_head.status().as_u16(), 200);
    assert_eq!(cold_head.body().as_slice(), b"");
    let expected_len = cold_head
        .headers()
        .get("Content-Length")
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.parse::<usize>().ok())
        .expect("cold HEAD Content-Length");
    assert!(expected_len > 0);
    assert_eq!(
        cold_head
            .headers()
            .get("X-Stratomicon-Thumbnail-Cache-Hit")
            .and_then(|value| value.to_str().ok()),
        Some("false")
    );
    let etag = cold_head
        .headers()
        .get("ETag")
        .and_then(|value| value.to_str().ok())
        .expect("cold HEAD ETag")
        .to_owned();
    assert_eq!(backend.calls.load(Ordering::SeqCst), 1);

    // 2. Warm HEAD uses header-only fast path with matching metadata and empty body.
    let warm_head = build_plugin_protocol_http_response(
        &state,
        &HttpMethod::HEAD,
        "/thumb/vault/md/assets/photo.png",
        Some("tauri://localhost"),
        None,
        None,
    );
    assert_eq!(warm_head.status().as_u16(), 200);
    assert_eq!(warm_head.body().as_slice(), b"");
    assert_eq!(
        warm_head
            .headers()
            .get("X-Stratomicon-Thumbnail-Cache-Hit")
            .and_then(|value| value.to_str().ok()),
        Some("true")
    );
    assert_eq!(
        warm_head
            .headers()
            .get("Content-Length")
            .and_then(|value| value.to_str().ok())
            .and_then(|value| value.parse::<usize>().ok()),
        Some(expected_len)
    );
    assert_eq!(
        warm_head
            .headers()
            .get("X-Stratomicon-Thumbnail-Width")
            .and_then(|value| value.to_str().ok()),
        Some("2")
    );
    assert_eq!(backend.calls.load(Ordering::SeqCst), 1);

    // 3. GET matches exact Content-Length and body byte length from cache.
    let get_resp = build_plugin_protocol_http_response(
        &state,
        &HttpMethod::GET,
        "/thumb/vault/md/assets/photo.png",
        Some("tauri://localhost"),
        None,
        None,
    );
    assert_eq!(get_resp.status().as_u16(), 200);
    assert_eq!(get_resp.body().len(), expected_len);
    assert_eq!(backend.calls.load(Ordering::SeqCst), 1);

    // 4. Conditional HEAD with matching If-None-Match returns 304 Not Modified.
    let not_modified = build_plugin_protocol_http_response(
        &state,
        &HttpMethod::HEAD,
        "/thumb/vault/md/assets/photo.png",
        Some("tauri://localhost"),
        Some(&etag),
        None,
    );
    assert_eq!(not_modified.status().as_u16(), 304);
    assert_eq!(not_modified.body().as_slice(), b"");

    let _ = std::fs::remove_dir_all(&root);
}

#[test]
fn vault_video_protocol_serves_video_mime_and_bounded_byte_range_chunks() {
    let root = unique_temp_dir("protocol-vault-video-range");
    let vault_dir = root.join("vault");
    std::fs::create_dir_all(vault_dir.join("clips")).expect("create clips dir");
    let video_bytes: Vec<u8> = (0..1024_usize)
        .map(|index| u8::try_from(index % 251).unwrap_or(0))
        .collect();
    std::fs::write(vault_dir.join("clips").join("demo.mp4"), &video_bytes).expect("write demo.mp4");

    let state = AppState::new(RuntimeMode::LocalVault);
    let _ = state
        .core()
        .open_vault(vault_dir.to_str().expect("utf8 vault path"), false)
        .expect("open vault");

    let partial = build_plugin_protocol_http_response(
        &state,
        &HttpMethod::GET,
        "/vault/clips/demo.mp4",
        Some("tauri://localhost"),
        None,
        Some("bytes=100-199"),
    );
    assert_eq!(partial.status().as_u16(), 206);
    assert_eq!(
        partial
            .headers()
            .get("Content-Type")
            .and_then(|value| value.to_str().ok()),
        Some("video/mp4")
    );
    assert_eq!(
        partial
            .headers()
            .get("Accept-Ranges")
            .and_then(|value| value.to_str().ok()),
        Some("bytes")
    );
    assert_eq!(
        partial
            .headers()
            .get("Content-Range")
            .and_then(|value| value.to_str().ok()),
        Some("bytes 100-199/1024")
    );
    assert_eq!(partial.body().as_slice(), &video_bytes[100..200]);

    let head = build_plugin_protocol_http_response(
        &state,
        &HttpMethod::HEAD,
        "/vault/clips/demo.mp4",
        Some("tauri://localhost"),
        None,
        None,
    );
    assert_eq!(head.status().as_u16(), 200);
    assert_eq!(
        head.headers()
            .get("Content-Type")
            .and_then(|value| value.to_str().ok()),
        Some("video/mp4")
    );
    assert_eq!(
        head.headers()
            .get("Content-Length")
            .and_then(|value| value.to_str().ok()),
        Some("1024")
    );

    let _ = std::fs::remove_dir_all(&root);
}

#[test]
fn protocol_vault_video_honors_last_modified_http_date_if_range_on_large_sparse_file() {
    use std::fs::File;
    use std::io::{Seek, SeekFrom, Write};
    use std::time::{Duration, SystemTime};

    let root = unique_temp_dir("protocol-vault-large-if-range");
    let vault_dir = root.join("vault");
    std::fs::create_dir_all(vault_dir.join("clips")).expect("create clips dir");

    let total_size: u64 = 33 * 1024 * 1024;
    let tail_marker = b"TAIL-MARKER-1234";
    let video_path = vault_dir.join("clips").join("large.mp4");
    {
        let mut file = File::create(&video_path).expect("create large.mp4");
        file.set_len(total_size).expect("set sparse 33 MiB length");
        file.seek(SeekFrom::Start(total_size - 16))
            .expect("seek tail");
        file.write_all(tail_marker).expect("write tail marker");
        let aged = SystemTime::now()
            .checked_sub(Duration::from_secs(120))
            .expect("aged mtime");
        file.set_modified(aged).expect("backdate mtime");
    }

    let fresh_payload = b"0123456789ABCDEF";
    std::fs::write(vault_dir.join("clips").join("fresh.mp4"), fresh_payload)
        .expect("write fresh.mp4");

    let state = AppState::new(RuntimeMode::LocalVault);
    let _ = state
        .core()
        .open_vault(vault_dir.to_str().expect("utf8 vault"), false)
        .expect("open vault");

    // 1. HEAD emits Last-Modified IMF-fixdate and exact >32 MiB Content-Length.
    let head = build_plugin_protocol_http_response(
        &state,
        &HttpMethod::HEAD,
        "/vault/clips/large.mp4",
        Some("tauri://localhost"),
        None,
        None,
    );
    assert_eq!(head.status().as_u16(), 200);
    assert_eq!(
        head.headers()
            .get("Content-Length")
            .and_then(|value| value.to_str().ok()),
        Some(total_size.to_string().as_str())
    );
    let last_modified = head
        .headers()
        .get("Last-Modified")
        .and_then(|value| value.to_str().ok())
        .expect("HEAD /vault/* must emit Last-Modified")
        .to_owned();
    assert!(
        last_modified.ends_with(" GMT"),
        "Last-Modified must be RFC 9110 IMF-fixdate: `{last_modified}`"
    );

    // 2. GET and HEAD with matching aged HTTP-date If-Range + tail Range return 206 Partial Content.
    let tail_start = total_size - 16;
    let tail_end = total_size - 1;
    let mut range_headers = HeaderMap::new();
    range_headers.insert(ORIGIN, HeaderValue::from_static("tauri://localhost"));
    range_headers.insert(
        IF_RANGE,
        HeaderValue::from_str(&last_modified).expect("valid Last-Modified"),
    );
    range_headers.insert(
        RANGE,
        HeaderValue::from_str(&format!("bytes={tail_start}-{tail_end}")).expect("valid range"),
    );
    let partial_get = build_plugin_protocol_http_response_from_headers(
        &state,
        &HttpMethod::GET,
        "/vault/clips/large.mp4",
        &range_headers,
    );
    assert_eq!(partial_get.status().as_u16(), 206);
    assert_eq!(
        partial_get
            .headers()
            .get("Last-Modified")
            .and_then(|value| value.to_str().ok()),
        Some(last_modified.as_str())
    );
    assert_eq!(
        partial_get
            .headers()
            .get("Content-Range")
            .and_then(|value| value.to_str().ok()),
        Some(format!("bytes {tail_start}-{tail_end}/{total_size}").as_str())
    );
    assert_eq!(partial_get.body().as_slice(), tail_marker);

    let partial_head = build_plugin_protocol_http_response_from_headers(
        &state,
        &HttpMethod::HEAD,
        "/vault/clips/large.mp4",
        &range_headers,
    );
    assert_eq!(partial_head.status().as_u16(), 206);
    assert_eq!(partial_head.body().as_slice(), b"");
    assert_eq!(
        partial_head
            .headers()
            .get("Content-Length")
            .and_then(|value| value.to_str().ok()),
        Some("16")
    );

    // 3. Freshly modified file (<1s age guard) ignores Range on HTTP-date If-Range and returns 200 OK.
    let fresh_head = build_plugin_protocol_http_response(
        &state,
        &HttpMethod::HEAD,
        "/vault/clips/fresh.mp4",
        Some("tauri://localhost"),
        None,
        None,
    );
    let fresh_lm = fresh_head
        .headers()
        .get("Last-Modified")
        .and_then(|value| value.to_str().ok())
        .expect("fresh HEAD must emit Last-Modified")
        .to_owned();
    let mut fresh_headers = HeaderMap::new();
    fresh_headers.insert(ORIGIN, HeaderValue::from_static("tauri://localhost"));
    fresh_headers.insert(
        IF_RANGE,
        HeaderValue::from_str(&fresh_lm).expect("valid fresh Last-Modified"),
    );
    fresh_headers.insert(RANGE, HeaderValue::from_static("bytes=0-3"));
    let fresh_get = build_plugin_protocol_http_response_from_headers(
        &state,
        &HttpMethod::GET,
        "/vault/clips/fresh.mp4",
        &fresh_headers,
    );
    assert_eq!(fresh_get.status().as_u16(), 200);
    assert_eq!(fresh_get.body().as_slice(), fresh_payload);

    let _ = std::fs::remove_dir_all(&root);
}

#[test]
fn protocol_non_2xx_outcomes_emit_sanitized_logs_without_tokens_or_os_paths() {
    use serde_json::Value;
    use stratomicon_core::LOCAL_SETTINGS_FILE_NAME;
    use stratomicon_protocol::{SettingsScopeDto, SettingsSetRequestDto};

    let root = unique_temp_dir("protocol-error-logging-secret-dir");
    let vault_dir = root.join("vault");
    std::fs::create_dir_all(&vault_dir).expect("create vault dir");
    std::fs::write(vault_dir.join("sample.txt"), b"0123456789").expect("write sample.txt");

    let state = AppState::new(RuntimeMode::LocalVault);
    let _ = state
        .core()
        .configure_settings_path(&root.join(LOCAL_SETTINGS_FILE_NAME))
        .expect("configure settings");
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
    let _ = state
        .core()
        .open_vault(vault_dir.to_str().expect("utf8 vault"), false)
        .expect("open vault");

    let secret_token = "9SecretGrantToken0123456789abcdefghijklmnopQ";
    assert_eq!(secret_token.len(), 44);

    // 400 invalid route -> Warn
    let r400 = build_plugin_protocol_http_response(
        &state,
        &HttpMethod::GET,
        "/unknown",
        Some("tauri://localhost"),
        None,
        None,
    );
    assert_eq!(r400.status().as_u16(), 400);

    // 404 unknown/revoked /system-file/<token> -> Debug (must never log token)
    let r_sys_404 = build_plugin_protocol_http_response(
        &state,
        &HttpMethod::GET,
        &format!("/system-file/{secret_token}"),
        Some("https://evil.example"),
        None,
        None,
    );
    assert_eq!(r_sys_404.status().as_u16(), 404);

    // 403 excluded vault file -> Warn
    let core_scope = SettingsScopeDto {
        kind: "global".to_owned(),
        name: "core".to_owned(),
    };
    let _ = state
        .core()
        .settings_set(SettingsSetRequestDto {
            bucket: "vault_shared".to_owned(),
            expected_vault_epoch: Some(1),
            key: "excluded_paths".to_owned(),
            scope: core_scope,
            value: serde_json::json!(["private/**"]),
        })
        .expect("set excluded paths");
    let r403 = build_plugin_protocol_http_response(
        &state,
        &HttpMethod::GET,
        "/vault/private/secret.txt",
        Some("tauri://localhost"),
        None,
        None,
    );
    assert_eq!(r403.status().as_u16(), 403);

    // 404 missing vault file -> Debug
    let r404 = build_plugin_protocol_http_response(
        &state,
        &HttpMethod::GET,
        "/vault/does-not-exist.mp4",
        Some("tauri://localhost"),
        None,
        None,
    );
    assert_eq!(r404.status().as_u16(), 404);

    // 405 unsupported method -> Warn
    let r405 = build_plugin_protocol_http_response(
        &state,
        &HttpMethod::POST,
        "/vault/sample.txt",
        Some("tauri://localhost"),
        None,
        None,
    );
    assert_eq!(r405.status().as_u16(), 405);

    // 416 unsatisfiable range -> Debug
    let r416 = build_plugin_protocol_http_response(
        &state,
        &HttpMethod::GET,
        "/vault/sample.txt",
        Some("tauri://localhost"),
        None,
        Some("bytes=9999-10000"),
    );
    assert_eq!(r416.status().as_u16(), 416);

    let logs = state.core().get_logs().expect("read logs");
    let has_protocol_log = |status: &str, level: &str, route_kind: &str| {
        logs.lines.iter().any(|line| {
            line.event.as_deref() == Some("protocol.request.failed")
                && line.level == Some(level)
                && line.fields.get("status").map(String::as_str) == Some(status)
                && line.fields.get("route_kind").map(String::as_str) == Some(route_kind)
                && line.fields.contains_key("method")
                && line.fields.contains_key("error_code")
        })
    };
    assert!(
        has_protocol_log("400", "warn", "invalid_route"),
        "expected 400 warn log: {:?}",
        logs.lines
    );
    assert!(
        has_protocol_log("404", "debug", "system_file"),
        "expected 404 system_file debug log: {:?}",
        logs.lines
    );
    assert!(
        has_protocol_log("403", "warn", "vault_file"),
        "expected 403 warn log: {:?}",
        logs.lines
    );
    assert!(
        has_protocol_log("404", "debug", "vault_file"),
        "expected 404 debug log: {:?}",
        logs.lines
    );
    assert!(
        has_protocol_log("405", "warn", "vault_file"),
        "expected 405 warn log: {:?}",
        logs.lines
    );
    assert!(
        has_protocol_log("416", "debug", "vault_file"),
        "expected 416 debug log: {:?}",
        logs.lines
    );

    let root_str = root.to_string_lossy();
    for line in &logs.lines {
        assert!(
            !line.text.contains(secret_token),
            "protocol logs must never leak raw grant tokens: {}",
            line.text
        );
        assert!(
            !line.text.contains(root_str.as_ref()),
            "protocol logs must never leak absolute OS paths: {}",
            line.text
        );
    }

    let _ = std::fs::remove_dir_all(&root);
}

#[test]
fn protocol_untrusted_active_html_and_xml_emit_attachment_while_svg_remains_inline() {
    let vault_dir = unique_temp_dir("active-doc-attachment");
    let _ = std::fs::remove_dir_all(&vault_dir);
    std::fs::create_dir_all(&vault_dir).expect("create vault dir");
    std::fs::write(vault_dir.join("page.html"), "<!doctype html><h1>Hi</h1>").expect("write html");
    std::fs::write(
        vault_dir.join("doc.xhtml"),
        "<html xmlns=\"http://www.w3.org/1999/xhtml\"></html>",
    )
    .expect("write xhtml");
    std::fs::write(vault_dir.join("feed.xml"), "<root/>").expect("write xml");
    std::fs::write(
        vault_dir.join("icon.svg"),
        "<svg xmlns=\"http://www.w3.org/2000/svg\"></svg>",
    )
    .expect("write svg");

    let state = AppState::new(RuntimeMode::LocalVault);
    let _ = state
        .core()
        .open_vault(vault_dir.to_str().expect("utf8 path"), false)
        .expect("open vault");

    for uri in ["/vault/page.html", "/vault/doc.xhtml", "/vault/feed.xml"] {
        for method in [HttpMethod::GET, HttpMethod::HEAD] {
            let response = build_plugin_protocol_http_response(
                &state,
                &method,
                uri,
                Some("tauri://localhost"),
                None,
                None,
            );
            assert_eq!(response.status().as_u16(), 200);
            assert_eq!(
                response
                    .headers()
                    .get("Content-Security-Policy")
                    .and_then(|value| value.to_str().ok()),
                Some(ACTIVE_DOCUMENT_SANDBOX_CSP),
                "expected sandbox CSP for `{uri}`"
            );
            assert_eq!(
                response
                    .headers()
                    .get("Content-Disposition")
                    .and_then(|value| value.to_str().ok()),
                Some("attachment"),
                "untrusted `{uri}` ({method}) must emit Content-Disposition: attachment"
            );
        }
    }

    let svg_response = build_plugin_protocol_http_response(
        &state,
        &HttpMethod::GET,
        "/vault/icon.svg",
        Some("tauri://localhost"),
        None,
        None,
    );
    assert_eq!(svg_response.status().as_u16(), 200);
    assert_eq!(
        svg_response
            .headers()
            .get("Content-Security-Policy")
            .and_then(|value| value.to_str().ok()),
        Some(ACTIVE_DOCUMENT_SANDBOX_CSP)
    );
    assert!(
        svg_response.headers().get("Content-Disposition").is_none(),
        "image/svg+xml must stay inline with sandbox CSP so <img> previews render"
    );

    let _ = std::fs::remove_dir_all(&vault_dir);
}

#[test]
fn protocol_records_trace_latency_event_when_trace_logging_is_enabled() {
    use serde_json::Value as JsonValue;
    use stratomicon_protocol::{SettingsScopeDto, SettingsSetRequestDto};

    let vault_dir = unique_temp_dir("protocol-trace");
    let _ = std::fs::remove_dir_all(&vault_dir);
    std::fs::create_dir_all(&vault_dir).expect("create vault dir");
    std::fs::write(vault_dir.join("note.txt"), b"hello trace").expect("write note");

    let state = AppState::new(RuntimeMode::LocalVault);
    let _ = state
        .core()
        .open_vault(vault_dir.to_str().expect("utf8 path"), false)
        .expect("open vault");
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
            value: JsonValue::Bool(true),
        })
        .expect("enable logging");
    let _ = state
        .core()
        .settings_set(SettingsSetRequestDto {
            bucket: "device".to_owned(),
            expected_vault_epoch: None,
            key: "level".to_owned(),
            scope: logging_scope,
            value: JsonValue::String("trace".to_owned()),
        })
        .expect("set trace level");

    let response = build_plugin_protocol_http_response(
        &state,
        &HttpMethod::GET,
        "/vault/note.txt",
        Some("tauri://localhost"),
        None,
        None,
    );
    assert_eq!(response.status().as_u16(), 200);

    let logs = state.core().get_logs().expect("read logs");
    assert!(
        logs.lines.iter().any(|line| {
            line.event.as_deref() == Some("protocol.request")
                && line.level == Some("trace")
                && line.fields.get("route_kind").map(String::as_str) == Some("vault_file")
                && line.fields.get("method").map(String::as_str) == Some("GET")
                && line.fields.get("status").map(String::as_str) == Some("200")
                && line.fields.get("bytes").map(String::as_str) == Some("11")
                && line.fields.contains_key("duration_ms")
                && line.fields.contains_key("duration_us")
        }),
        "expected protocol.request trace telemetry event: {:?}",
        logs.lines
    );

    let _ = std::fs::remove_dir_all(&vault_dir);
}

#[cfg(not(target_os = "android"))]
#[test]
fn protocol_media_limiter_enforces_concurrency_and_inflight_byte_budget() {
    use std::time::Duration;

    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_time()
        .build()
        .expect("build runtime");
    runtime.block_on(async {
        let limiter = Arc::new(ProtocolMediaLimiter::with_limits(2, 64 * 1024 * 1024));
        let first = limiter
            .acquire(32 * 1024 * 1024)
            .await
            .expect("first 32 MiB permit");
        let second = limiter
            .acquire(32 * 1024 * 1024)
            .await
            .expect("second 32 MiB permit");
        assert_eq!(limiter.available_concurrency(), 0);
        assert_eq!(limiter.available_budget_quanta(), 0);

        let blocked =
            tokio::time::timeout(Duration::from_millis(30), limiter.acquire(2 * 1024 * 1024)).await;
        assert!(
            blocked.is_err(),
            "third acquisition must wait until permits release"
        );

        drop(first);
        drop(second);
        let wide_limiter = Arc::new(ProtocolMediaLimiter::with_limits(8, 64 * 1024 * 1024));
        let first_wide = wide_limiter
            .acquire(32 * 1024 * 1024)
            .await
            .expect("first wide permit");
        let second_wide = wide_limiter
            .acquire(32 * 1024 * 1024)
            .await
            .expect("second wide permit");
        assert_eq!(wide_limiter.available_concurrency(), 6);
        assert_eq!(wide_limiter.available_budget_quanta(), 0);
        let budget_blocked = tokio::time::timeout(
            Duration::from_millis(30),
            wide_limiter.acquire(32 * 1024 * 1024),
        )
        .await;
        assert!(
            budget_blocked.is_err(),
            "64 MiB byte budget must block third 32 MiB request even with concurrency slots free"
        );
        let head_permit = tokio::time::timeout(Duration::from_millis(30), wide_limiter.acquire(0))
            .await
            .expect("HEAD permit must not block on byte budget")
            .expect("HEAD permit acquired");
        assert_eq!(wide_limiter.available_concurrency(), 5);
        drop(head_permit);
        drop(first_wide);
        drop(second_wide);
        assert_eq!(wide_limiter.available_concurrency(), 8);
    });
}
