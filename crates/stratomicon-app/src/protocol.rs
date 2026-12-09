// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Safe URI parsing and response building for the `stratomicon-plugin://` custom protocol.
//!
//! Supported routes:
//! - `/plugins/<plugin_id>/<asset_path>` -> read-only plugin UI JS/CSS assets contained in plugin root
//! - `/vault/<relative_vault_path>` -> read-only vault files (for example `.pdf`) contained in vault root

use stratomicon_library::{
    has_unsafe_relative_path_pattern, is_valid_plugin_id, percent_decode_utf8, PercentDecodeError,
};
use stratomicon_protocol::ConditionalBinaryResponse;
use tauri::http::Response as HttpResponse;

use crate::error::IpcError;
use crate::ipc::AppState;

/// Custom protocol scheme registered by the Tauri v2 shell for plugin assets and vault previews.
pub const PLUGIN_PROTOCOL_SCHEME: &str = "stratomicon-plugin";

/// Decoded protocol route targeting either a plugin asset or a vault file.
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum PluginProtocolRoute {
    /// Read-only asset inside a registered plugin directory.
    PluginAsset {
        /// Normalized relative path inside the plugin root.
        asset_path: String,
        /// Registered plugin identifier.
        plugin_id: String,
    },
    /// Read-only file inside the currently open vault.
    VaultFile {
        /// Normalized relative path inside the active vault.
        relative_path: String,
    },
}

/// Parses and validates a custom-protocol request URI path, rejecting traversal and control bytes.
///
/// # Errors
///
/// Returns `Err(&'static str)` describing why the route is malformed or unsafe.
pub fn parse_protocol_route(raw_uri_path: &str) -> Result<PluginProtocolRoute, &'static str> {
    let path_without_query = raw_uri_path
        .split(['?', '#'])
        .next()
        .unwrap_or(raw_uri_path);
    let trimmed = path_without_query.trim_start_matches('/');
    let Some((prefix, remainder)) = trimmed.split_once('/') else {
        return Err("Missing protocol route prefix.");
    };

    match prefix {
        "plugins" => {
            let Some((raw_plugin_id, raw_asset_path)) = remainder.split_once('/') else {
                return Err("Plugin asset route must specify plugin ID and asset path.");
            };
            let plugin_id = percent_decode_path(raw_plugin_id)?;
            let asset_path = percent_decode_path(raw_asset_path)?;
            if !is_valid_plugin_id(&plugin_id)
                || asset_path.is_empty()
                || has_unsafe_relative_path_pattern(&asset_path)
            {
                return Err("Plugin asset path is invalid.");
            }
            Ok(PluginProtocolRoute::PluginAsset {
                asset_path,
                plugin_id,
            })
        }
        "vault" => {
            let relative_path = percent_decode_path(remainder)?;
            if relative_path.is_empty() || has_unsafe_relative_path_pattern(&relative_path) {
                return Err("Vault file path is invalid.");
            }
            Ok(PluginProtocolRoute::VaultFile { relative_path })
        }
        _ => Err("Unsupported protocol route."),
    }
}

/// Builds a sanitized HTTP response for a `stratomicon-plugin://` request with validated CORS,
/// `Cache-Control`, zero-read `ETag` / `If-None-Match` (`304 Not Modified`), and single byte-range
/// (`206 Partial Content` / `416 Range Not Satisfiable`) support for vault files.
pub(crate) fn build_plugin_protocol_http_response(
    state: &AppState,
    uri_path: &str,
    raw_origin: Option<&str>,
    raw_if_none_match: Option<&str>,
    raw_range: Option<&str>,
) -> HttpResponse<Vec<u8>> {
    let allowed_origin = allowed_plugin_protocol_origin(raw_origin);
    let route = match parse_protocol_route(uri_path) {
        Ok(parsed) => parsed,
        Err(message) => {
            return build_error_http_response(400, message.as_bytes().to_vec(), allowed_origin);
        }
    };

    let outcome = match route {
        PluginProtocolRoute::PluginAsset {
            asset_path,
            plugin_id,
        } => state
            .core()
            .read_plugin_asset_conditional(&plugin_id, &asset_path, raw_if_none_match)
            .map_err(IpcError::from),
        PluginProtocolRoute::VaultFile { relative_path } => state
            .core()
            .read_vault_file_conditional(&relative_path, raw_if_none_match, raw_range)
            .map_err(IpcError::from),
    };

    match outcome {
        Ok(conditional) => build_conditional_http_response(conditional, allowed_origin),
        Err(error) => build_error_http_response(
            status_code_for_ipc_error(&error),
            error.public_message().as_bytes().to_vec(),
            allowed_origin,
        ),
    }
}

/// Returns the validated Tauri `WebView` or plugin-protocol self-origin permitted to receive CORS
/// headers for `stratomicon-plugin://` assets, rejecting external web origins and opaque `"null"`.
fn allowed_plugin_protocol_origin(raw_origin: Option<&str>) -> Option<&'static str> {
    match raw_origin.map(str::trim) {
        Some("tauri://localhost") => Some("tauri://localhost"),
        Some("http://tauri.localhost") => Some("http://tauri.localhost"),
        Some("https://tauri.localhost") => Some("https://tauri.localhost"),
        Some("stratomicon-plugin://localhost") => Some("stratomicon-plugin://localhost"),
        Some("http://stratomicon-plugin.localhost") => Some("http://stratomicon-plugin.localhost"),
        Some("https://stratomicon-plugin.localhost") => {
            Some("https://stratomicon-plugin.localhost")
        }
        _ => None,
    }
}

/// Projects a [`ConditionalBinaryResponse`] into a sanitized `stratomicon-plugin://` HTTP response.
fn build_conditional_http_response(
    conditional: ConditionalBinaryResponse,
    allowed_origin: Option<&'static str>,
) -> HttpResponse<Vec<u8>> {
    match conditional {
        ConditionalBinaryResponse::NotModified { etag } => {
            let mut builder = HttpResponse::builder()
                .status(304)
                .header("Cache-Control", "no-cache")
                .header("ETag", etag)
                .header("X-Content-Type-Options", "nosniff")
                .header("Vary", "Origin");
            if let Some(origin) = allowed_origin {
                builder = builder.header("Access-Control-Allow-Origin", origin);
            }
            builder
                .body(Vec::new())
                .unwrap_or_else(|_| HttpResponse::new(Vec::new()))
        }
        ConditionalBinaryResponse::RangeNotSatisfiable { total_size } => {
            let mut builder = HttpResponse::builder()
                .status(416)
                .header("Content-Range", format!("bytes */{total_size}"))
                .header("X-Content-Type-Options", "nosniff")
                .header("Vary", "Origin");
            if let Some(origin) = allowed_origin {
                builder = builder.header("Access-Control-Allow-Origin", origin);
            }
            builder
                .body(Vec::new())
                .unwrap_or_else(|_| HttpResponse::new(Vec::new()))
        }
        ConditionalBinaryResponse::Partial {
            body,
            content_type,
            end,
            etag,
            start,
            total_size,
        } => {
            let mut builder = HttpResponse::builder()
                .status(206)
                .header("Content-Type", content_type)
                .header("Accept-Ranges", "bytes")
                .header("Content-Range", format!("bytes {start}-{end}/{total_size}"))
                .header("Content-Length", body.len().to_string())
                .header("Cache-Control", "no-cache")
                .header("ETag", etag)
                .header("X-Content-Type-Options", "nosniff")
                .header("Vary", "Origin");
            if let Some(origin) = allowed_origin {
                builder = builder.header("Access-Control-Allow-Origin", origin);
            }
            builder
                .body(body)
                .unwrap_or_else(|_| HttpResponse::new(Vec::new()))
        }
        ConditionalBinaryResponse::Full {
            body,
            content_type,
            etag,
            supports_ranges,
        } => {
            let mut builder = HttpResponse::builder()
                .status(200)
                .header("Content-Type", content_type)
                .header("Cache-Control", "no-cache")
                .header("ETag", etag)
                .header("X-Content-Type-Options", "nosniff")
                .header("Vary", "Origin");
            if supports_ranges {
                builder = builder.header("Accept-Ranges", "bytes");
            }
            if let Some(origin) = allowed_origin {
                builder = builder.header("Access-Control-Allow-Origin", origin);
            }
            builder
                .body(body)
                .unwrap_or_else(|_| HttpResponse::new(Vec::new()))
        }
    }
}

/// Builds a sanitized plain-text error response for invalid or rejected protocol requests.
fn build_error_http_response(
    status_code: u16,
    body: Vec<u8>,
    allowed_origin: Option<&'static str>,
) -> HttpResponse<Vec<u8>> {
    let mut builder = HttpResponse::builder()
        .status(status_code)
        .header("Content-Type", "text/plain; charset=utf-8")
        .header("X-Content-Type-Options", "nosniff")
        .header("Vary", "Origin");
    if let Some(origin) = allowed_origin {
        builder = builder.header("Access-Control-Allow-Origin", origin);
    }
    builder
        .body(body)
        .unwrap_or_else(|_| HttpResponse::new(Vec::new()))
}

/// Percent-decodes a URI path segment string while rejecting malformed escapes and null bytes.
fn percent_decode_path(raw: &str) -> Result<String, &'static str> {
    percent_decode_utf8(raw).map_err(|error| match error {
        PercentDecodeError::MalformedEscape => "Malformed percent-encoding in URI.",
        PercentDecodeError::NullByte => "Null byte rejected in URI.",
        PercentDecodeError::InvalidUtf8 => "URI path must be valid UTF-8.",
    })
}

/// Maps a sanitized [`IpcError`] code to an appropriate HTTP status code.
fn status_code_for_ipc_error(error: &IpcError) -> u16 {
    match error.code() {
        "plugin_disabled" => 403,
        "file_not_found" | "plugin_asset_not_found" | "plugin_not_found" => 404,
        "plugin_asset_too_large" => 413,
        "invalid_plugin_relative_path" | "invalid_relative_vault_path" | "vault_not_open" => 400,
        _ => 500,
    }
}

#[cfg(test)]
mod tests {
    use std::path::PathBuf;

    use stratomicon_core::RuntimeMode;

    use super::*;

    struct TestProtocolResponse {
        body: Vec<u8>,
        content_type: String,
        status_code: u16,
    }

    fn resolve_protocol_response(state: &AppState, raw_uri_path: &str) -> TestProtocolResponse {
        let response = build_plugin_protocol_http_response(state, raw_uri_path, None, None, None);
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
            parse_protocol_route("/plugins/pdf/ui/pdf-viewer.js"),
            Ok(PluginProtocolRoute::PluginAsset {
                asset_path: "ui/pdf-viewer.js".into(),
                plugin_id: "pdf".into(),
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
            "/plugins/../ui/pdf-viewer.js",
            "/plugins/%2e%2e/ui/pdf-viewer.js",
            "/plugins/BadId/ui/pdf-viewer.js",
            "/plugins/pdf/../secret.txt",
            "/plugins/pdf/%2e%2e/secret.txt",
            "/plugins/pdf/ui/bad%00.js",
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

        let script = resolve_protocol_response(&state, "/plugins/pdf/ui/pdf-viewer.js");
        assert_eq!(script.status_code, 200);
        assert_eq!(script.content_type, "text/javascript; charset=utf-8");
        assert!(
            String::from_utf8_lossy(&script.body).contains("StratomiconPdfViewer"),
            "served asset must contain Web Component source"
        );

        let missing = resolve_protocol_response(&state, "/plugins/pdf/ui/does-not-exist.js");
        assert_eq!(missing.status_code, 404);

        let escape = resolve_protocol_response(&state, "/plugins/pdf/../../Cargo.toml");
        assert_eq!(escape.status_code, 400);
    }

    #[test]
    fn protocol_http_response_emits_etag_cache_control_and_returns_304_on_if_none_match() {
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
            "/plugins/pdf/ui/pdf-viewer.js",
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
        let etag = initial
            .headers()
            .get("ETag")
            .and_then(|value| value.to_str().ok())
            .expect("200 response must emit ETag")
            .to_owned();
        assert!(etag.starts_with('"') && etag.ends_with('"'));
        assert!(!initial.body().is_empty());

        let cached = build_plugin_protocol_http_response(
            &state,
            "/plugins/pdf/ui/pdf-viewer.js",
            Some("tauri://localhost"),
            Some(&etag),
            None,
        );
        assert_eq!(cached.status().as_u16(), 304);
        assert!(cached.body().is_empty());
        assert_eq!(
            cached
                .headers()
                .get("ETag")
                .and_then(|value| value.to_str().ok()),
            Some(etag.as_str())
        );

        let weak_cached = build_plugin_protocol_http_response(
            &state,
            "/plugins/pdf/ui/pdf-viewer.js",
            Some("tauri://localhost"),
            Some(&format!("\"other\", W/{etag}")),
            None,
        );
        assert_eq!(weak_cached.status().as_u16(), 304);
        assert!(weak_cached.body().is_empty());

        let mismatched_response = build_plugin_protocol_http_response(
            &state,
            "/plugins/pdf/ui/pdf-viewer.js",
            Some("tauri://localhost"),
            Some("\"00000000000000000000000000000000\""),
            None,
        );
        assert_eq!(mismatched_response.status().as_u16(), 200);
        assert!(!mismatched_response.body().is_empty());
    }

    #[test]
    fn protocol_http_response_supports_vault_file_range_206_416_and_zero_read_304() {
        let vault_dir =
            std::env::temp_dir().join(format!("stratomicon-protocol-range-{}", std::process::id()));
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
            "/vault/sample.pdf",
            Some("tauri://localhost"),
            Some(&etag),
            Some("bytes=0-3"),
        );
        assert_eq!(not_modified.status().as_u16(), 304);
        assert!(not_modified.body().is_empty());

        let partial = build_plugin_protocol_http_response(
            &state,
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
            "/vault/sample.pdf",
            Some("tauri://localhost"),
            None,
            Some("bytes=100-200"),
        );
        assert_eq!(unsatisfiable.status().as_u16(), 416);
        assert!(unsatisfiable.body().is_empty());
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
        let temp_dir =
            std::env::temp_dir().join(format!("stratomicon-protocol-nomp-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&temp_dir);
        std::fs::create_dir_all(temp_dir.join("sample").join("ui")).expect("create folder");
        std::fs::write(
            temp_dir.join("sample").join("plugin.nom"),
            "NOM 1.0.0\n\nplugin 1sAmPlE001 2026-12-06T00:00:00Z {\n    plugin_spec 0.3.0\n    id sample\n    name \"Sample\"\n    version 0.1.0\n    origin core\n\n    ui ui-main 2026-12-06T00:00:00Z {\n        entry \"ui/app.js\"\n        tag_name stratomicon-sample\n    }\n}\n",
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
                b"NOM 1.0.0\n\nplugin 1sAmPlE001 2026-12-06T00:00:00Z {\n    plugin_spec 0.3.0\n    id sample\n    name \"Sample\"\n    version 0.2.0\n    origin core\n\n    ui ui-main 2026-12-06T00:00:00Z {\n        entry \"ui/app.js\"\n        tag_name stratomicon-sample\n    }\n}\n",
            ),
            ("ui/app.js", b"export const version = '0.2.0-nomp';"),
        ]);
        std::fs::write(temp_dir.join("sample-0.2.0.nomp"), archive_bytes)
            .expect("write newer nomp");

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
            .configure_core_plugins_dir_excluding(&core_plugins, &["app-*"])
            .expect("core plugins must load with app-* excluded");
        assert!(count >= 1);

        let plugins = state.core().list_plugins().expect("list plugins");
        assert!(!plugins.iter().any(|entry| entry.id.starts_with("app-")));
        assert!(plugins.iter().any(|entry| entry.id == "pdf"));

        let excluded_base = resolve_protocol_response(&state, "/plugins/app-base/ui/app-base.js");
        assert_eq!(excluded_base.status_code, 404);

        let excluded_log = resolve_protocol_response(&state, "/plugins/app-log/ui/app-log.js");
        assert_eq!(excluded_log.status_code, 404);

        let pdf_asset = resolve_protocol_response(&state, "/plugins/pdf/ui/pdf-viewer.js");
        assert_eq!(pdf_asset.status_code, 200);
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
            resolve_protocol_response(&state, "/plugins/pdf/ui/pdf-viewer.js").status_code,
            200
        );
        let disabled = state
            .set_plugin_enabled("pdf", false)
            .expect("disabling pdf plugin must succeed");
        assert!(!disabled.active);
        assert_eq!(
            resolve_protocol_response(&state, "/plugins/pdf/ui/pdf-viewer.js").status_code,
            403
        );

        let reenabled = state
            .set_plugin_enabled("pdf", true)
            .expect("re-enabling pdf plugin must succeed");
        assert!(reenabled.active);
        assert_eq!(
            resolve_protocol_response(&state, "/plugins/pdf/ui/pdf-viewer.js").status_code,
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
    fn plugin_protocol_serves_mermaid_sandbox_module_with_plugin_self_origin_cors() {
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
                "/plugins/mermaid/ui/mermaid-sandbox.js",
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
                "sandbox iframe origin `{iframe_origin}` must receive CORS header for ES modules"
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
        }
    }
}
