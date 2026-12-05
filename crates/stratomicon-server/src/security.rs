// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Pure security validators for origins, bearer authentication, URI decoding, and static files.

use std::fs::{self, File};
use std::io::Read;
use std::path::Path;

use stratomicon_library::{
    constant_time_eq_bytes, has_unsafe_relative_path_pattern, mime_type_for_path,
    percent_decode_utf8 as library_percent_decode_utf8,
};

use crate::error::ServerError;

/// Maximum permitted byte length for a decoded relative URI path segment string.
const MAX_DECODED_PATH_BYTES: usize = 1024;

/// Maximum permitted byte length for a static frontend debug asset (4 MiB).
const MAX_STATIC_ASSET_BYTES: usize = 4 * 1024 * 1024;

/// Compares two byte slices in constant time with respect to matching lengths.
#[must_use]
pub fn constant_time_eq(left: &[u8], right: &[u8]) -> bool {
    constant_time_eq_bytes(left, right)
}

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

    if authority.is_empty()
        || authority.contains('/')
        || authority.contains('?')
        || authority.contains('#')
        || authority.contains('@')
        || authority.bytes().any(|byte| byte <= 0x20 || byte >= 0x7F)
    {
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

/// Reads a bounded static frontend file strictly contained inside `root`.
///
/// # Errors
///
/// Returns [`ServerError`] when the path escapes `root`, is missing, or exceeds size bounds.
pub fn resolve_contained_static_file(
    root: &Path,
    relative_path: &str,
) -> Result<(Vec<u8>, &'static str), ServerError> {
    let decoded = percent_decode_relative_path(relative_path)?;
    let canonical_root = fs::canonicalize(root).map_err(|_| ServerError::StaticAssetNotFound)?;
    let candidate = canonical_root.join(&decoded);
    let canonical_file =
        fs::canonicalize(&candidate).map_err(|_| ServerError::StaticAssetNotFound)?;

    if !canonical_file.starts_with(&canonical_root) || !canonical_file.is_file() {
        return Err(ServerError::InvalidPathSegment);
    }

    let metadata = fs::metadata(&canonical_file).map_err(|_| ServerError::StaticAssetNotFound)?;
    let file_size = usize::try_from(metadata.len()).unwrap_or(usize::MAX);
    if file_size > MAX_STATIC_ASSET_BYTES {
        return Err(ServerError::PayloadTooLarge);
    }

    let mut file = File::open(&canonical_file).map_err(|_| ServerError::StaticAssetNotFound)?;
    let mut bytes = Vec::with_capacity(file_size);
    file.by_ref()
        .take((MAX_STATIC_ASSET_BYTES + 1) as u64)
        .read_to_end(&mut bytes)
        .map_err(|_| ServerError::StaticAssetNotFound)?;
    if bytes.len() > MAX_STATIC_ASSET_BYTES {
        return Err(ServerError::PayloadTooLarge);
    }

    Ok((bytes, mime_type_for_path(&decoded)))
}
