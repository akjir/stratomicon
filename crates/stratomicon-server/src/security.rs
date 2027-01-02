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

use stratomicon_core::SettingsScope;
use stratomicon_library::{
    has_unsafe_relative_path_pattern, mime_type_for_path,
    percent_decode_utf8 as library_percent_decode_utf8,
};

use crate::error::ServerError;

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

/// Linux/Android `O_NOFOLLOW | O_NONBLOCK` flags for `arm`/`aarch64`/`powerpc`/`powerpc64`.
#[cfg(all(
    any(target_os = "linux", target_os = "android"),
    any(
        target_arch = "arm",
        target_arch = "aarch64",
        target_arch = "powerpc",
        target_arch = "powerpc64"
    )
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
            target_arch = "powerpc",
            target_arch = "powerpc64",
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

/// Returns true when `(scope, key)` targets `global:server.allow_remote_vault_switch`.
#[must_use]
pub(crate) fn is_remote_vault_switch_option(scope: &SettingsScope, key: &str) -> bool {
    is_remote_vault_switch_scope(scope) && key == "allow_remote_vault_switch"
}

/// Returns true when `scope` targets the `global:server` domain.
#[must_use]
pub(crate) fn is_remote_vault_switch_scope(scope: &SettingsScope) -> bool {
    matches!(scope, SettingsScope::Global(name) if name == "server")
}

/// Returns true when `(scope, key)` targets `global:core.excluded_paths`.
#[must_use]
pub(crate) fn is_vault_exclusions_option(scope: &SettingsScope, key: &str) -> bool {
    is_vault_exclusions_scope(scope) && key == "excluded_paths"
}

/// Returns true when `scope` targets the `global:core` domain.
#[must_use]
pub(crate) fn is_vault_exclusions_scope(scope: &SettingsScope) -> bool {
    matches!(scope, SettingsScope::Global(name) if name == "core")
}

/// Opens a verified static frontend file strictly contained inside an already-canonicalized
/// `canonical_root` without reading body bytes, enforcing size bounds against [`MAX_STATIC_ASSET_BYTES`].
///
/// # Errors
///
/// Returns [`ServerError`] when the path escapes `canonical_root`, traverses a symlink, is not a
/// regular file, is missing, or exceeds [`MAX_STATIC_ASSET_BYTES`].
pub(crate) fn open_contained_static_file_from_canonical(
    canonical_root: &Path,
    relative_path: &str,
) -> Result<(File, Metadata, &'static str), ServerError> {
    let decoded = percent_decode_relative_path(relative_path)?;
    let (verified_path, verified_metadata) = verify_no_symlink_segments(canonical_root, &decoded)?;
    let canonical_file =
        fs::canonicalize(&verified_path).map_err(|_| ServerError::StaticAssetNotFound)?;
    if !canonical_file.starts_with(canonical_root) {
        return Err(ServerError::InvalidPathSegment);
    }

    let (file, open_metadata) = open_regular_file_nofollow(&verified_path, &verified_metadata)?;
    let max_bytes_u64 = u64::try_from(MAX_STATIC_ASSET_BYTES).unwrap_or(u64::MAX);
    if open_metadata.len() > max_bytes_u64 {
        return Err(ServerError::PayloadTooLarge);
    }
    Ok((file, open_metadata, mime_type_for_path(&decoded)))
}

/// Reads an already-opened static frontend file bounded by [`MAX_STATIC_ASSET_BYTES`].
///
/// # Errors
///
/// Returns [`ServerError::PayloadTooLarge`] or [`ServerError::StaticAssetNotFound`] if reading fails.
pub(crate) fn read_bounded_static_file(
    file: File,
    open_metadata: &Metadata,
) -> Result<Vec<u8>, ServerError> {
    read_bounded_regular_file(file, open_metadata, MAX_STATIC_ASSET_BYTES)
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
    let (file, open_metadata, content_type) =
        open_contained_static_file_from_canonical(canonical_root, relative_path)?;
    let bytes = read_bounded_static_file(file, &open_metadata)?;
    Ok((bytes, content_type))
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
    fn embedded_settings_lock_predicates_match_server_switch_and_core_exclusions_only() {
        let server_scope = SettingsScope::global("server").expect("server scope");
        let core_scope = SettingsScope::global("core").expect("core scope");
        let history_scope = SettingsScope::global("history").expect("history scope");
        let plugin_server_scope = SettingsScope::plugin("server").expect("plugin server scope");

        assert!(is_remote_vault_switch_scope(&server_scope));
        assert!(!is_remote_vault_switch_scope(&core_scope));
        assert!(!is_remote_vault_switch_scope(&plugin_server_scope));
        assert!(is_remote_vault_switch_option(
            &server_scope,
            "allow_remote_vault_switch"
        ));
        assert!(!is_remote_vault_switch_option(&server_scope, "auto_start"));
        assert!(!is_remote_vault_switch_option(
            &plugin_server_scope,
            "allow_remote_vault_switch"
        ));

        assert!(is_vault_exclusions_scope(&core_scope));
        assert!(!is_vault_exclusions_scope(&history_scope));
        assert!(!is_vault_exclusions_scope(&server_scope));
        assert!(is_vault_exclusions_option(&core_scope, "excluded_paths"));
        assert!(!is_vault_exclusions_option(
            &core_scope,
            "seed_starter_vault"
        ));
        assert!(!is_vault_exclusions_option(
            &history_scope,
            "excluded_paths"
        ));
    }
}
