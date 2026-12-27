// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Pure security validators for origins, bearer authentication, URI decoding, and static files.

use std::fs::{self, File, Metadata, OpenOptions};
use std::io::{Error as IoError, ErrorKind, Read};
#[cfg(unix)]
use std::os::unix::fs::{MetadataExt, OpenOptionsExt};
#[cfg(windows)]
use std::os::windows::fs::{MetadataExt, OpenOptionsExt};
use std::path::{Path, PathBuf};

use stratomicon_core::{ConfigScope, CONFIG_FILE_NAME, MAX_CONFIG_FILE_BYTES};
use stratomicon_library::nom_base::{
    parse_nom_base, parse_nom_base_str, ArgumentToken, BlockMember, BlockNode,
};
use stratomicon_library::{
    has_unsafe_relative_path_pattern, is_valid_path_exclusion_pattern, mime_type_for_path,
    percent_decode_utf8 as library_percent_decode_utf8, MAX_PATH_EXCLUSION_PATTERNS,
};

use crate::error::ServerError;

/// Internal Stratomicon metadata directory inside a vault root.
const INTERNAL_METADATA_DIRECTORY: &str = ".stratomicon";

/// Maximum permitted byte length for a decoded relative URI path segment string.
const MAX_DECODED_PATH_BYTES: usize = 1024;

/// Maximum permitted byte length for a static frontend debug asset (4 MiB).
const MAX_STATIC_ASSET_BYTES: usize = 4 * 1024 * 1024;

/// Linux/Android `ELOOP` errno returned when `O_NOFOLLOW` encounters a symbolic link.
#[cfg(any(target_os = "linux", target_os = "android"))]
const UNIX_ERRNO_ELOOP: i32 = 40;

/// Apple (`iOS`/`macOS`) `ELOOP` errno returned when `O_NOFOLLOW` encounters a symbolic link.
#[cfg(target_vendor = "apple")]
const UNIX_ERRNO_ELOOP: i32 = 62;

/// Unix `ENXIO` errno returned when `O_NONBLOCK` open encounters a special device/pipe.
#[cfg(any(target_os = "linux", target_os = "android", target_vendor = "apple"))]
const UNIX_ERRNO_ENXIO: i32 = 6;

/// Linux/Android `O_NOFOLLOW | O_NONBLOCK` flags for `arm`/`aarch64`.
#[cfg(all(
    any(target_os = "linux", target_os = "android"),
    any(target_arch = "arm", target_arch = "aarch64")
))]
const UNIX_OPEN_NOFOLLOW_NONBLOCK: i32 = 0x8000 | 0x800;

/// Linux/Android `O_NOFOLLOW | O_NONBLOCK` flags for `x86`/`x86_64` and `asm-generic` architectures.
#[cfg(all(
    any(target_os = "linux", target_os = "android"),
    any(
        target_arch = "x86",
        target_arch = "x86_64",
        target_arch = "riscv32",
        target_arch = "riscv64",
        target_arch = "s390x",
        target_arch = "loongarch64"
    )
))]
const UNIX_OPEN_NOFOLLOW_NONBLOCK: i32 = 0x2_0000 | 0x800;

/// Apple (`iOS`/`macOS`) `O_NOFOLLOW | O_NONBLOCK` flags.
#[cfg(target_vendor = "apple")]
const UNIX_OPEN_NOFOLLOW_NONBLOCK: i32 = 0x0100 | 0x0004;

/// Fallback Unix custom open flags when architecture-specific flag values are unknown.
#[cfg(all(
    unix,
    not(target_vendor = "apple"),
    not(all(
        any(target_os = "linux", target_os = "android"),
        any(
            target_arch = "arm",
            target_arch = "aarch64",
            target_arch = "x86",
            target_arch = "x86_64",
            target_arch = "riscv32",
            target_arch = "riscv64",
            target_arch = "s390x",
            target_arch = "loongarch64"
        )
    ))
))]
const UNIX_OPEN_NOFOLLOW_NONBLOCK: i32 = 0;

/// Windows `FILE_ATTRIBUTE_REPARSE_POINT` bit identifying symlinks and junctions.
#[cfg(windows)]
const WINDOWS_FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x0400;

/// Windows `FILE_FLAG_OPEN_REPARSE_POINT` flag opening reparse points without dereferencing.
#[cfg(windows)]
const WINDOWS_FILE_FLAG_OPEN_REPARSE_POINT: u32 = 0x0020_0000;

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

/// Safely reads `core.seed_starter_vault` from `<vault_root>/.stratomicon/config.nom` strictly
/// when it is a regular non-symlink `STRAT-CONFIG 0.8.0` `tier vault_shared` file.
///
/// Ignores missing, symlinked, oversized, malformed, or non-`vault_shared` files (including
/// untrusted `tier device` files inside synced vaults per `STRAT-CONFIG-003`).
#[must_use]
pub fn read_vault_shared_seed_starter_vault(vault_root: &Path) -> Option<bool> {
    let internal_dir = vault_root.join(INTERNAL_METADATA_DIRECTORY);
    let internal_meta = fs::symlink_metadata(&internal_dir).ok()?;
    if is_symlink_or_reparse_point(&internal_meta) || !internal_meta.is_dir() {
        return None;
    }

    let config_path = internal_dir.join(CONFIG_FILE_NAME);
    let link_metadata = fs::symlink_metadata(&config_path).ok()?;
    if is_symlink_or_reparse_point(&link_metadata) || !link_metadata.file_type().is_file() {
        return None;
    }

    let (file, open_metadata) = open_regular_file_nofollow(&config_path, &link_metadata).ok()?;
    let bytes = read_bounded_regular_file(file, &open_metadata, MAX_CONFIG_FILE_BYTES).ok()?;
    extract_vault_shared_seed_starter_vault(&bytes)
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

/// Inspects raw `STRAT-CONFIG` source and returns the effective `core.excluded_paths` string list
/// when the input parses cleanly as a `config` document without duplicate `core` blocks.
///
/// Returns `None` when the input fails size/parse/value checks so `CoreApi::save_raw_config_nom`
/// can report the exact underlying configuration validation error.
#[must_use]
pub(crate) fn extract_raw_vault_excluded_paths(raw_source: &str) -> Option<Vec<String>> {
    if raw_source.len() > MAX_CONFIG_FILE_BYTES {
        return None;
    }
    let file_node = parse_nom_base_str(raw_source).ok()?;
    if file_node.entity.directive != "config" {
        return None;
    }
    let mut core_blocks: usize = 0;
    let mut effective_paths = Vec::new();
    for block in &file_node.entity.blocks {
        if block.directive != "core" {
            continue;
        }
        core_blocks += 1;
        if core_blocks > 1 {
            return None;
        }
        if let Some(parsed) = extract_core_block_excluded_paths(block).ok()? {
            effective_paths = parsed;
        }
    }
    Some(effective_paths)
}

/// Returns true when `(scope, key)` targets `server.allow_remote_vault_switch`.
#[must_use]
pub(crate) fn is_remote_vault_switch_option(scope: &ConfigScope, key: &str) -> bool {
    matches!(scope, ConfigScope::Module(name) if name == "server")
        && key == "allow_remote_vault_switch"
}

/// Returns true when `(scope, key)` targets `core.excluded_paths`.
#[must_use]
pub(crate) fn is_vault_exclusions_option(scope: &ConfigScope, key: &str) -> bool {
    matches!(scope, ConfigScope::Module(name) if name == "core") && key == "excluded_paths"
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
    let (verified_path, verified_metadata) = verify_no_symlink_segments(canonical_root, &decoded)?;
    let canonical_file =
        fs::canonicalize(&verified_path).map_err(|_| ServerError::StaticAssetNotFound)?;
    if !canonical_file.starts_with(canonical_root) {
        return Err(ServerError::InvalidPathSegment);
    }

    let (file, open_metadata) = open_regular_file_nofollow(&verified_path, &verified_metadata)?;
    let bytes = read_bounded_regular_file(file, &open_metadata, MAX_STATIC_ASSET_BYTES)?;

    Ok((bytes, mime_type_for_path(&decoded)))
}

/// Applies platform-specific no-follow and non-blocking flags onto `options`.
fn apply_nofollow_open_flags(options: &mut OpenOptions) {
    #[cfg(unix)]
    {
        if UNIX_OPEN_NOFOLLOW_NONBLOCK != 0 {
            options.custom_flags(UNIX_OPEN_NOFOLLOW_NONBLOCK);
        }
    }
    #[cfg(windows)]
    {
        options.custom_flags(WINDOWS_FILE_FLAG_OPEN_REPARSE_POINT);
    }
    #[cfg(not(any(unix, windows)))]
    {
        let _ = options;
    }
}

/// Extracts the `excluded_paths` string list inside a single `core` config block.
///
/// Returns `Err(())` when an `excluded_paths` field is duplicated, malformed, oversized, or holds
/// invalid exclusion patterns so callers can defer to core's typed validation error.
fn extract_core_block_excluded_paths(block: &BlockNode) -> Result<Option<Vec<String>>, ()> {
    let mut resolved = None;
    for member in &block.children {
        let BlockMember::Field(field) = member else {
            continue;
        };
        if field.name != "excluded_paths" {
            continue;
        }
        if resolved.is_some() || field.arguments.is_empty() {
            return Err(());
        }
        let items: Vec<String> = if field.arguments.len() == 1 {
            match &field.arguments[0] {
                ArgumentToken::QuotedString(text) => vec![text.clone()],
                ArgumentToken::BareWord(raw) => {
                    if raw == "true" || raw == "false" || raw.parse::<i64>().is_ok() {
                        return Err(());
                    }
                    vec![raw.clone()]
                }
            }
        } else {
            field
                .arguments
                .iter()
                .map(|token| token.as_str().to_owned())
                .collect()
        };
        if items.len() > MAX_PATH_EXCLUSION_PATTERNS
            || !items
                .iter()
                .all(|item| is_valid_path_exclusion_pattern(item))
        {
            return Err(());
        }
        resolved = Some(items);
    }
    Ok(resolved)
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

/// Extracts `core.seed_starter_vault` from raw `STRAT-CONFIG 0.8.0` bytes strictly for `tier vault_shared`.
fn extract_vault_shared_seed_starter_vault(bytes: &[u8]) -> Option<bool> {
    if bytes.len() > MAX_CONFIG_FILE_BYTES {
        return None;
    }
    let file_node = parse_nom_base(bytes).ok()?;
    if file_node.entity.directive != "config" {
        return None;
    }

    let mut has_spec = false;
    let mut is_vault_shared = false;
    for field in &file_node.entity.fields {
        match field.name.as_str() {
            "config_spec" => match field.arguments.as_slice() {
                [ArgumentToken::BareWord(version)] if !has_spec && version == "0.8.0" => {
                    has_spec = true;
                }
                _ => return None,
            },
            "tier" => match field.arguments.as_slice() {
                [ArgumentToken::BareWord(tier)] if !is_vault_shared && tier == "vault_shared" => {
                    is_vault_shared = true;
                }
                _ => return None,
            },
            "vault_id" => return None,
            _ => {}
        }
    }
    if !has_spec || !is_vault_shared {
        return None;
    }

    let mut core_blocks: Vec<&BlockNode> = file_node
        .entity
        .blocks
        .iter()
        .filter(|block| block.directive == "core")
        .collect();
    core_blocks.sort_unstable_by(|left, right| {
        left.modified
            .cmp(&right.modified)
            .then_with(|| left.id.as_bytes().cmp(right.id.as_bytes()))
    });

    let mut resolved = None;
    for block in core_blocks {
        for member in &block.children {
            let BlockMember::Field(field) = member else {
                continue;
            };
            if field.name != "seed_starter_vault" {
                continue;
            }
            match field.arguments.as_slice() {
                [ArgumentToken::BareWord(token)] if token == "true" => resolved = Some(true),
                [ArgumentToken::BareWord(token)] if token == "false" => resolved = Some(false),
                _ => {}
            }
        }
    }
    resolved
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

/// Returns true when `metadata` represents a symbolic link or Windows reparse point.
fn is_symlink_or_reparse_point(metadata: &Metadata) -> bool {
    #[cfg(windows)]
    {
        metadata.file_type().is_symlink()
            || (metadata.file_attributes() & WINDOWS_FILE_ATTRIBUTE_REPARSE_POINT) != 0
    }
    #[cfg(not(windows))]
    {
        metadata.file_type().is_symlink()
    }
}

/// Checks in a single byte pass that an origin authority is non-empty and free of forbidden bytes.
fn is_valid_loopback_authority_chars(authority: &str) -> bool {
    !authority.is_empty()
        && !authority
            .bytes()
            .any(|byte| byte <= 0x20 || byte >= 0x7F || matches!(byte, b'/' | b'?' | b'#' | b'@'))
}

/// Maps platform no-follow open failures onto sanitized [`ServerError`] variants.
fn map_nofollow_open_error(error: &IoError) -> ServerError {
    if error.kind() == ErrorKind::NotFound {
        return ServerError::StaticAssetNotFound;
    }
    #[cfg(any(target_os = "linux", target_os = "android", target_vendor = "apple"))]
    if matches!(
        error.raw_os_error(),
        Some(UNIX_ERRNO_ELOOP | UNIX_ERRNO_ENXIO)
    ) {
        return ServerError::InvalidPathSegment;
    }
    ServerError::StaticAssetNotFound
}

/// Opens `path` read-only with platform no-follow/non-blocking flags (`O_NOFOLLOW | O_NONBLOCK`
/// on Unix, `FILE_FLAG_OPEN_REPARSE_POINT` on Windows) and verifies regular-file status plus
/// Unix `(dev, ino)` identity equality against `expected_metadata`.
fn open_regular_file_nofollow(
    path: &Path,
    expected_metadata: &Metadata,
) -> Result<(File, Metadata), ServerError> {
    let mut options = OpenOptions::new();
    options.read(true);
    apply_nofollow_open_flags(&mut options);

    let file = options
        .open(path)
        .map_err(|error| map_nofollow_open_error(&error))?;
    let open_metadata = file
        .metadata()
        .map_err(|_| ServerError::StaticAssetNotFound)?;
    if is_symlink_or_reparse_point(&open_metadata) || !open_metadata.is_file() {
        return Err(ServerError::InvalidPathSegment);
    }
    #[cfg(unix)]
    if open_metadata.dev() != expected_metadata.dev()
        || open_metadata.ino() != expected_metadata.ino()
    {
        return Err(ServerError::InvalidPathSegment);
    }
    #[cfg(not(unix))]
    let _ = expected_metadata;

    Ok((file, open_metadata))
}

/// Reads at most `max_bytes` from an already-opened regular file enforcing post-open and streaming limits.
fn read_bounded_regular_file(
    mut file: File,
    open_metadata: &Metadata,
    max_bytes: usize,
) -> Result<Vec<u8>, ServerError> {
    let max_bytes_u64 = u64::try_from(max_bytes).unwrap_or(u64::MAX);
    if open_metadata.len() > max_bytes_u64 {
        return Err(ServerError::PayloadTooLarge);
    }

    let initial_capacity = usize::try_from(open_metadata.len())
        .unwrap_or(max_bytes)
        .min(max_bytes);
    let mut bytes = Vec::with_capacity(initial_capacity);
    file.by_ref()
        .take(max_bytes_u64.saturating_add(1))
        .read_to_end(&mut bytes)
        .map_err(|_| ServerError::StaticAssetNotFound)?;
    if bytes.len() > max_bytes {
        return Err(ServerError::PayloadTooLarge);
    }
    Ok(bytes)
}

/// Walks every path segment under `canonical_root`, rejecting symlinks, reparse points, and
/// non-regular final entries and returning the verified target path plus final `symlink_metadata`.
fn verify_no_symlink_segments(
    canonical_root: &Path,
    decoded_relative_path: &str,
) -> Result<(PathBuf, Metadata), ServerError> {
    let root_metadata =
        fs::symlink_metadata(canonical_root).map_err(|_| ServerError::StaticAssetNotFound)?;
    if is_symlink_or_reparse_point(&root_metadata) || !root_metadata.is_dir() {
        return Err(ServerError::InvalidPathSegment);
    }

    let mut current = canonical_root.to_path_buf();
    let mut final_metadata: Option<Metadata> = None;
    for segment in decoded_relative_path.split('/') {
        current.push(segment);
        let segment_metadata =
            fs::symlink_metadata(&current).map_err(|_| ServerError::StaticAssetNotFound)?;
        if is_symlink_or_reparse_point(&segment_metadata) {
            return Err(ServerError::InvalidPathSegment);
        }
        final_metadata = Some(segment_metadata);
    }
    let Some(metadata) = final_metadata else {
        return Err(ServerError::InvalidPathSegment);
    };
    if !metadata.file_type().is_file() {
        return Err(ServerError::InvalidPathSegment);
    }
    Ok((current, metadata))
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

    #[cfg(unix)]
    #[test]
    fn static_file_resolver_blocks_concurrent_symlink_toctou_swap() {
        use std::os::unix::fs::symlink;
        use std::sync::atomic::AtomicBool;
        use std::sync::Arc;
        use std::thread;

        let root = unique_temp_dir("toctou-root");
        let outside = unique_temp_dir("toctou-outside");
        let staging = unique_temp_dir("toctou-staging");
        fs::create_dir_all(&root).expect("root dir");
        fs::create_dir_all(&outside).expect("outside dir");
        fs::create_dir_all(&staging).expect("staging dir");

        let outside_secret = outside.join("secret.txt");
        fs::write(&outside_secret, "outside-secret").expect("outside secret");
        let target_asset = root.join("asset.js");
        fs::write(&target_asset, "inside").expect("initial inside file");

        let keep_running = Arc::new(AtomicBool::new(true));
        let worker_flag = Arc::clone(&keep_running);
        let worker_target = target_asset.clone();
        let worker_staging = staging.clone();
        let worker_secret = outside_secret.clone();

        let swapper = thread::spawn(move || {
            let mut iteration: u64 = 0;
            while worker_flag.load(Ordering::Acquire) {
                let staged = worker_staging.join(format!("swap-{iteration}"));
                if iteration % 2 == 0 {
                    let _ = symlink(&worker_secret, &staged);
                } else {
                    let _ = fs::write(&staged, "inside");
                }
                let _ = fs::rename(&staged, &worker_target);
                iteration = iteration.wrapping_add(1);
            }
        });

        let mut leaked_outside_secret = false;
        let mut unexpected_error: Option<ServerError> = None;
        for _ in 0..8_000 {
            match resolve_contained_static_file(&root, "asset.js") {
                Ok((bytes, _)) => {
                    if bytes != b"inside" {
                        leaked_outside_secret = true;
                        break;
                    }
                }
                Err(ServerError::InvalidPathSegment | ServerError::StaticAssetNotFound) => {}
                Err(other) => {
                    unexpected_error = Some(other);
                    break;
                }
            }
        }

        keep_running.store(false, Ordering::Release);
        swapper.join().expect("swapper thread must exit");
        let _ = fs::remove_dir_all(&root);
        let _ = fs::remove_dir_all(&outside);
        let _ = fs::remove_dir_all(&staging);

        assert!(
            unexpected_error.is_none(),
            "unexpected error during TOCTOU race test: {unexpected_error:?}"
        );
        assert!(
            !leaked_outside_secret,
            "resolve_contained_static_file followed a concurrently swapped symlink outside root"
        );
    }

    #[cfg(unix)]
    #[test]
    fn static_file_resolver_rejects_fifo_without_blocking() {
        use std::process::Command;

        let root = unique_temp_dir("fifo-check");
        fs::create_dir_all(&root).expect("root dir");
        let fifo_path = root.join("pipe.js");
        let mkfifo_ok = Command::new("mkfifo")
            .arg("--")
            .arg(&fifo_path)
            .status()
            .is_ok_and(|status| status.success());
        if mkfifo_ok {
            let dummy_file = root.join("regular.js");
            fs::write(&dummy_file, "ok").expect("regular file");
            let dummy_meta = fs::symlink_metadata(&dummy_file).expect("regular meta");
            assert!(
                matches!(
                    open_regular_file_nofollow(&fifo_path, &dummy_meta),
                    Err(ServerError::InvalidPathSegment)
                ),
                "O_NONBLOCK open must reject FIFO immediately without blocking"
            );
            assert!(matches!(
                resolve_contained_static_file(&root, "pipe.js"),
                Err(ServerError::InvalidPathSegment)
            ));
        }

        let _ = fs::remove_dir_all(&root);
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

    #[test]
    fn raw_vault_excluded_paths_extractor_handles_defaults_lists_single_values_and_invalid_shapes()
    {
        let without_core = "\
NOM 1.0.0

config 4cFgRoOt01 2026-04-01T00:00:00Z {
    config_spec 0.8.0
    tier device
}
";
        assert_eq!(
            extract_raw_vault_excluded_paths(without_core),
            Some(Vec::new())
        );

        let single_pattern = "\
NOM 1.0.0

config 4cFgRoOt01 2026-04-01T00:00:00Z {
    config_spec 0.8.0
    tier device

    core 4cOrEbLk01 2026-04-01T00:00:00Z {
        excluded_paths \"Notizen/\"
    }
}
";
        assert_eq!(
            extract_raw_vault_excluded_paths(single_pattern),
            Some(vec!["Notizen/".to_owned()])
        );

        let list_patterns = "\
NOM 1.0.0

config 4cFgRoOt01 2026-04-01T00:00:00Z {
    config_spec 0.8.0
    tier device

    core 4cOrEbLk01 2026-04-01T00:00:00Z {
        excluded_paths \"Agents/\" \"AGENTS.md\" \"Notizen/\"
    }
}
";
        assert_eq!(
            extract_raw_vault_excluded_paths(list_patterns),
            Some(vec![
                "Agents/".to_owned(),
                "AGENTS.md".to_owned(),
                "Notizen/".to_owned(),
            ])
        );

        let invalid_traversal = "\
NOM 1.0.0

config 4cFgRoOt01 2026-04-01T00:00:00Z {
    config_spec 0.8.0
    tier device

    core 4cOrEbLk01 2026-04-01T00:00:00Z {
        excluded_paths \"../secret\"
    }
}
";
        assert_eq!(extract_raw_vault_excluded_paths(invalid_traversal), None);
        assert_eq!(extract_raw_vault_excluded_paths("not valid nom"), None);
        assert!(is_vault_exclusions_option(
            &ConfigScope::module("core").expect("core scope"),
            "excluded_paths"
        ));
        assert!(!is_vault_exclusions_option(
            &ConfigScope::module("history").expect("history scope"),
            "excluded_paths"
        ));
    }

    #[test]
    fn read_vault_shared_seed_starter_vault_preserves_forward_compatible_entity_header_fields() {
        use stratomicon_core::{ConfigValue, CoreApi, RuntimeMode};

        let vault_directory = unique_temp_dir("vault-shared-ext-field");
        let meta_directory = vault_directory.join(".stratomicon");
        fs::create_dir_all(&meta_directory).expect("create .stratomicon");
        fs::write(
            meta_directory.join("config.nom"),
            concat!(
                "NOM 1.0.0\n\n",
                "config 4kM9pQr2Tx 2026-12-06T12:00:00Z {\n",
                "    config_spec 0.8.0\n",
                "    tier vault_shared\n",
                "    future_header_field \"v2\"\n\n",
                "    core 3xN9rT 2026-12-06T12:00:00Z {\n",
                "        seed_starter_vault false\n",
                "    }\n",
                "}\n",
            ),
        )
        .expect("write forward-compatible vault_shared config.nom");

        // CoreApi accepts the forward-compatible vault_shared file per STRAT-CONFIG-004 #5.
        let mut core = CoreApi::new(RuntimeMode::LocalVault);
        let _ = core
            .open_vault(vault_directory.to_str().expect("utf8 path"), false)
            .expect("CoreApi accepts forward-compatible vault_shared config");
        assert_eq!(
            core.get_config_option(
                &ConfigScope::module("core").expect("core scope"),
                "seed_starter_vault",
            )
            .expect("read seed_starter_vault"),
            Some(ConfigValue::Bool(false))
        );

        let detected = read_vault_shared_seed_starter_vault(&vault_directory);
        let _ = fs::remove_dir_all(&vault_directory);

        assert_eq!(
            detected,
            Some(false),
            "read_vault_shared_seed_starter_vault must honor STRAT-CONFIG-004 #5 forward-compatible direct entity fields"
        );

        // Forbidden vault_id on tier vault_shared and duplicate config_spec/tier must still fail closed.
        let forbidden_vault_id = concat!(
            "NOM 1.0.0\n\n",
            "config 4kM9pQr2Tx 2026-12-06T12:00:00Z {\n",
            "    config_spec 0.8.0\n",
            "    tier vault_shared\n",
            "    vault_id 8pQr2mK4nV\n\n",
            "    core 3xN9rT 2026-12-06T12:00:00Z {\n",
            "        seed_starter_vault false\n",
            "    }\n",
            "}\n",
        );
        assert_eq!(
            extract_vault_shared_seed_starter_vault(forbidden_vault_id.as_bytes()),
            None,
            "vault_id must be rejected on tier vault_shared"
        );

        let duplicate_tier = concat!(
            "NOM 1.0.0\n\n",
            "config 4kM9pQr2Tx 2026-12-06T12:00:00Z {\n",
            "    config_spec 0.8.0\n",
            "    tier vault_shared\n",
            "    tier vault_shared\n\n",
            "    core 3xN9rT 2026-12-06T12:00:00Z {\n",
            "        seed_starter_vault false\n",
            "    }\n",
            "}\n",
        );
        assert_eq!(
            extract_vault_shared_seed_starter_vault(duplicate_tier.as_bytes()),
            None,
            "duplicate tier header field must be rejected"
        );
    }
}
