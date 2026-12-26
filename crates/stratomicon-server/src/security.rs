// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Pure security validators for origins, bearer authentication, URI decoding, and static files.

use std::fs::{self, File};
use std::io::Read;
use std::path::{Path, PathBuf};

use stratomicon_core::{ConfigScope, MAX_CONFIG_FILE_BYTES};
use stratomicon_library::nom_base::{parse_nom_base_str, ArgumentToken, BlockMember, BlockNode};
use stratomicon_library::{
    has_unsafe_relative_path_pattern, mime_type_for_path,
    percent_decode_utf8 as library_percent_decode_utf8,
};

use crate::error::ServerError;

/// Maximum permitted byte length for a decoded relative URI path segment string.
const MAX_DECODED_PATH_BYTES: usize = 1024;

/// Maximum permitted byte length for a static frontend debug asset (4 MiB).
const MAX_STATIC_ASSET_BYTES: usize = 4 * 1024 * 1024;

/// Extracts the raw bearer token from an HTTP `Authorization` header value.
#[must_use]
pub fn extract_bearer_token(header_value: &str) -> Option<&str> {
    let trimmed = header_value.trim();
    let (scheme, token) = trimmed.split_once(' ')?;
    if !scheme.eq_ignore_ascii_case("bearer") {
        return None;
    }
    let candidate = token.trim();
    if candidate.is_empty() || candidate.bytes().any(|byte| byte <= 0x20 || byte >= 0x7F) {
        return None;
    }
    Some(candidate)
}

/// Returns true only when `host` is a valid loopback HTTP `Host` authority (`localhost`,
/// `127.0.0.1`, or `[::1]`) with an optional valid `u16` port and no path or credentials.
#[must_use]
pub fn is_allowed_loopback_host(host: &str) -> bool {
    is_allowed_loopback_authority(host)
}

/// Returns true only when `origin` is a valid HTTP(S) loopback origin without path or credentials.
#[must_use]
pub fn is_allowed_loopback_origin(origin: &str) -> bool {
    let authority = if let Some(rest) = origin.strip_prefix("http://") {
        rest
    } else if let Some(rest) = origin.strip_prefix("https://") {
        rest
    } else {
        return false;
    };

    is_allowed_loopback_authority(authority)
}

/// Percent-decodes a relative URI path while rejecting traversal, hidden segments, and null bytes.
///
/// # Errors
///
/// Returns [`ServerError::InvalidPathSegment`] for malformed escapes or unsafe path segments.
pub fn percent_decode_relative_path(raw: &str) -> Result<String, ServerError> {
    if raw.is_empty() || raw.len() > MAX_DECODED_PATH_BYTES * 3 {
        return Err(ServerError::InvalidPathSegment);
    }

    let decoded = library_percent_decode_utf8(raw).map_err(|_| ServerError::InvalidPathSegment)?;
    if decoded.is_empty()
        || decoded.len() > MAX_DECODED_PATH_BYTES
        || has_unsafe_relative_path_pattern(&decoded)
    {
        return Err(ServerError::InvalidPathSegment);
    }
    Ok(decoded)
}

/// Percent-decodes a single URI path segment while rejecting slashes (`/` or `%2F`), traversal,
/// hidden segments, and null bytes.
///
/// # Errors
///
/// Returns [`ServerError::InvalidPathSegment`] for malformed escapes, path separators, or unsafe segments.
pub fn percent_decode_single_segment(raw: &str) -> Result<String, ServerError> {
    let decoded = percent_decode_relative_path(raw)?;
    if decoded.contains('/') {
        return Err(ServerError::InvalidPathSegment);
    }
    Ok(decoded)
}

/// Reads a bounded static frontend file strictly contained inside `root`.
///
/// # Errors
///
/// Returns [`ServerError`] when the path escapes `root`, traverses a symlink, is missing,
/// or exceeds size bounds.
pub fn resolve_contained_static_file(
    root: &Path,
    relative_path: &str,
) -> Result<(Vec<u8>, &'static str), ServerError> {
    let canonical_root = fs::canonicalize(root).map_err(|_| ServerError::StaticAssetNotFound)?;
    resolve_contained_static_file_from_canonical(&canonical_root, relative_path)
}

/// Inspects raw `STRAT-CONFIG 0.8.0` source and returns the effective `server.allow_remote_vault_switch`
/// boolean value when the input parses cleanly as a `config` document without duplicate `server` blocks.
///
/// Returns `None` when the input fails size/parse/value checks so `CoreApi::save_raw_config_nom`
/// can report the exact underlying configuration validation error.
#[must_use]
pub(crate) fn extract_raw_remote_vault_switch(raw_source: &str) -> Option<bool> {
    if raw_source.len() > MAX_CONFIG_FILE_BYTES {
        return None;
    }
    let file_node = parse_nom_base_str(raw_source).ok()?;
    if file_node.entity.directive != "config" {
        return None;
    }
    let mut server_blocks: usize = 0;
    let mut effective_value = false;
    for block in &file_node.entity.blocks {
        if block.directive != "server" {
            continue;
        }
        server_blocks += 1;
        if server_blocks > 1 {
            return None;
        }
        if let Some(parsed) = extract_server_block_remote_vault_switch(block).ok()? {
            effective_value = parsed;
        }
    }
    Some(effective_value)
}

/// Returns true when `(scope, key)` targets `server.allow_remote_vault_switch`.
#[must_use]
pub(crate) fn is_remote_vault_switch_option(scope: &ConfigScope, key: &str) -> bool {
    matches!(scope, ConfigScope::Module(name) if name == "server")
        && key == "allow_remote_vault_switch"
}

/// Reads a bounded static frontend file strictly contained inside an already-canonicalized `canonical_root`.
///
/// # Errors
///
/// Returns [`ServerError`] when the path escapes `canonical_root`, traverses a symlink, is not a
/// regular file, is missing, or exceeds [`MAX_STATIC_ASSET_BYTES`].
pub(crate) fn resolve_contained_static_file_from_canonical(
    canonical_root: &Path,
    relative_path: &str,
) -> Result<(Vec<u8>, &'static str), ServerError> {
    let decoded = percent_decode_relative_path(relative_path)?;
    let verified_path = verify_no_symlink_segments(canonical_root, &decoded)?;
    let canonical_file =
        fs::canonicalize(&verified_path).map_err(|_| ServerError::StaticAssetNotFound)?;
    if !canonical_file.starts_with(canonical_root) {
        return Err(ServerError::InvalidPathSegment);
    }

    let mut file = File::open(&canonical_file).map_err(|_| ServerError::StaticAssetNotFound)?;
    let open_metadata = file
        .metadata()
        .map_err(|_| ServerError::StaticAssetNotFound)?;
    if !open_metadata.is_file() {
        return Err(ServerError::InvalidPathSegment);
    }

    let max_asset_bytes = u64::try_from(MAX_STATIC_ASSET_BYTES).unwrap_or(u64::MAX);
    if open_metadata.len() > max_asset_bytes {
        return Err(ServerError::PayloadTooLarge);
    }

    let initial_capacity = usize::try_from(open_metadata.len())
        .unwrap_or(MAX_STATIC_ASSET_BYTES)
        .min(MAX_STATIC_ASSET_BYTES);
    let mut bytes = Vec::with_capacity(initial_capacity);
    file.by_ref()
        .take(max_asset_bytes.saturating_add(1))
        .read_to_end(&mut bytes)
        .map_err(|_| ServerError::StaticAssetNotFound)?;
    if bytes.len() > MAX_STATIC_ASSET_BYTES {
        return Err(ServerError::PayloadTooLarge);
    }

    Ok((bytes, mime_type_for_path(&decoded)))
}

/// Extracts the final `allow_remote_vault_switch` boolean inside a single `server` config block.
///
/// Returns `Err(())` when an `allow_remote_vault_switch` field carries a non-boolean token so
/// callers can defer to core's typed validation error.
fn extract_server_block_remote_vault_switch(block: &BlockNode) -> Result<Option<bool>, ()> {
    let mut resolved = None;
    for member in &block.children {
        let BlockMember::Field(field) = member else {
            continue;
        };
        if field.name != "allow_remote_vault_switch" {
            continue;
        }
        match field.arguments.as_slice() {
            [ArgumentToken::BareWord(token)] if token == "true" => resolved = Some(true),
            [ArgumentToken::BareWord(token)] if token == "false" => resolved = Some(false),
            _ => return Err(()),
        }
    }
    Ok(resolved)
}

/// Validates a bare `host[:port]` authority against the strict local loopback allowlist.
fn is_allowed_loopback_authority(authority: &str) -> bool {
    if !is_valid_loopback_authority_chars(authority) {
        return false;
    }

    let (host, port_part) = if let Some(rest) = authority.strip_prefix("[::1]") {
        if rest.is_empty() {
            ("[::1]", None)
        } else if let Some(port) = rest.strip_prefix(':') {
            ("[::1]", Some(port))
        } else {
            return false;
        }
    } else if let Some((raw_host, raw_port)) = authority.split_once(':') {
        (raw_host, Some(raw_port))
    } else {
        (authority, None)
    };

    let valid_host =
        host.eq_ignore_ascii_case("localhost") || host == "127.0.0.1" || host == "[::1]";
    if !valid_host {
        return false;
    }

    match port_part {
        None => true,
        Some(raw_port) => {
            !raw_port.is_empty()
                && raw_port.bytes().all(|byte| byte.is_ascii_digit())
                && raw_port.parse::<u16>().is_ok()
        }
    }
}

/// Checks in a single byte pass that an origin authority is non-empty and free of forbidden bytes.
fn is_valid_loopback_authority_chars(authority: &str) -> bool {
    !authority.is_empty()
        && !authority
            .bytes()
            .any(|byte| byte <= 0x20 || byte >= 0x7F || matches!(byte, b'/' | b'?' | b'#' | b'@'))
}

/// Walks every path segment under `canonical_root`, rejecting symlinks and non-regular final entries
/// before opening the file handle.
fn verify_no_symlink_segments(
    canonical_root: &Path,
    decoded_relative_path: &str,
) -> Result<PathBuf, ServerError> {
    let mut current = canonical_root.to_path_buf();
    let mut final_is_regular_file = false;
    for segment in decoded_relative_path.split('/') {
        current.push(segment);
        let segment_metadata =
            fs::symlink_metadata(&current).map_err(|_| ServerError::StaticAssetNotFound)?;
        let file_type = segment_metadata.file_type();
        if file_type.is_symlink() {
            return Err(ServerError::InvalidPathSegment);
        }
        final_is_regular_file = file_type.is_file();
    }
    if !final_is_regular_file {
        return Err(ServerError::InvalidPathSegment);
    }
    Ok(current)
}

#[cfg(test)]
mod tests {
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::time::{SystemTime, UNIX_EPOCH};

    use super::*;

    static TEST_DIR_SEQUENCE: AtomicU64 = AtomicU64::new(0);

    fn unique_temp_dir(label: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_or(0, |duration| duration.as_nanos());
        let sequence = TEST_DIR_SEQUENCE.fetch_add(1, Ordering::Relaxed);
        std::env::temp_dir().join(format!(
            "stratomicon-security-{label}-{}-{nanos}-{sequence}",
            std::process::id()
        ))
    }

    #[test]
    fn loopback_host_validator_accepts_loopback_authorities_and_rejects_foreign_hosts() {
        for allowed in [
            "localhost",
            "LOCALHOST:3847",
            "127.0.0.1",
            "127.0.0.1:3847",
            "[::1]",
            "[::1]:3847",
        ] {
            assert!(
                is_allowed_loopback_host(allowed),
                "expected allowed loopback Host `{allowed}`"
            );
        }
        for rejected in [
            "",
            "evil.example.com",
            "evil.example.com:3847",
            "localhost.evil.com",
            "127.0.0.1:99999",
            "127.0.0.1:",
            "http://127.0.0.1:3847",
            "user@127.0.0.1:3847",
            "127.0.0.1:3847/path",
            " 127.0.0.1:3847",
        ] {
            assert!(
                !is_allowed_loopback_host(rejected),
                "expected rejected Host `{rejected}`"
            );
        }
    }

    #[test]
    fn single_segment_decoder_rejects_encoded_and_literal_slashes() {
        assert_eq!(
            percent_decode_single_segment("4wElC0mE1a").expect("valid entity id"),
            "4wElC0mE1a"
        );
        for invalid in [
            "abc/def",
            "abc%2Fdef",
            "abc%2fdef",
            "../escape",
            "%2e%2e",
            "bad%00id",
        ] {
            assert!(
                percent_decode_single_segment(invalid).is_err(),
                "expected single-segment rejection for `{invalid}`"
            );
        }
    }

    #[test]
    fn static_file_resolver_serves_regular_files_and_rejects_directories_and_traversal() {
        let root = unique_temp_dir("regular-check");
        fs::create_dir_all(root.join("nested")).expect("nested dir");
        fs::write(root.join("nested").join("ok.js"), "console.warn('ok');").expect("ok asset");

        let (bytes, content_type) =
            resolve_contained_static_file(&root, "nested/ok.js").expect("regular file allowed");
        assert_eq!(bytes, b"console.warn('ok');");
        assert_eq!(content_type, "text/javascript; charset=utf-8");

        assert!(matches!(
            resolve_contained_static_file(&root, "nested"),
            Err(ServerError::InvalidPathSegment)
        ));
        assert!(matches!(
            resolve_contained_static_file(&root, "nested/missing.js"),
            Err(ServerError::StaticAssetNotFound)
        ));
        assert!(matches!(
            resolve_contained_static_file(&root, "../escape.js"),
            Err(ServerError::InvalidPathSegment)
        ));

        let _ = fs::remove_dir_all(&root);
    }

    #[cfg(unix)]
    #[test]
    fn static_file_resolver_rejects_symlink_segments() {
        use std::os::unix::fs::symlink;

        let root = unique_temp_dir("symlink-check");
        let outside = unique_temp_dir("symlink-outside");
        fs::create_dir_all(&root).expect("root dir");
        fs::create_dir_all(&outside).expect("outside dir");
        fs::write(outside.join("secret.txt"), "top secret").expect("outside file");
        symlink(outside.join("secret.txt"), root.join("link.js")).expect("file symlink");
        symlink(&outside, root.join("dirlink")).expect("dir symlink");

        assert!(matches!(
            resolve_contained_static_file(&root, "link.js"),
            Err(ServerError::InvalidPathSegment)
        ));
        assert!(matches!(
            resolve_contained_static_file(&root, "dirlink/secret.txt"),
            Err(ServerError::InvalidPathSegment)
        ));

        let _ = fs::remove_dir_all(&root);
        let _ = fs::remove_dir_all(&outside);
    }

    #[test]
    fn raw_remote_vault_switch_extractor_detects_defaults_overrides_and_invalid_shapes() {
        let without_server = "\
NOM 1.0.0

config 4cFgRoOt01 2026-04-01T00:00:00Z {
    config_spec 0.8.0
    tier device
}
";
        assert_eq!(extract_raw_remote_vault_switch(without_server), Some(false));

        let enabled_source = "\
NOM 1.0.0

config 4cFgRoOt01 2026-04-01T00:00:00Z {
    config_spec 0.8.0
    tier device

    server 4sErVeR001 2026-04-01T00:00:00Z {
        allow_remote_vault_switch true
    }
}
";
        assert_eq!(extract_raw_remote_vault_switch(enabled_source), Some(true));

        let invalid_type = "\
NOM 1.0.0

config 4cFgRoOt01 2026-04-01T00:00:00Z {
    config_spec 0.8.0
    tier device

    server 4sErVeR001 2026-04-01T00:00:00Z {
        allow_remote_vault_switch \"true\"
    }
}
";
        assert_eq!(extract_raw_remote_vault_switch(invalid_type), None);
        assert_eq!(extract_raw_remote_vault_switch("not valid nom"), None);
    }
}
