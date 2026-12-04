// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Pure security validators for origins, bearer authentication, URI decoding, and static files.

use std::fs::{self, File};
use std::io::Read;
use std::path::Path;

use crate::error::ServerError;

/// Maximum permitted byte length for a decoded relative URI path segment string.
const MAX_DECODED_PATH_BYTES: usize = 1024;

/// Maximum permitted byte length for a static frontend debug asset (4 MiB).
const MAX_STATIC_ASSET_BYTES: usize = 4 * 1024 * 1024;

/// Compares two byte slices in constant time with respect to matching lengths.
#[must_use]
pub fn constant_time_eq(left: &[u8], right: &[u8]) -> bool {
    if left.len() != right.len() {
        return false;
    }
    let mut diff: u8 = 0;
    for (left_byte, right_byte) in left.iter().zip(right.iter()) {
        diff |= left_byte ^ right_byte;
    }
    diff == 0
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

    let decoded = percent_decode_utf8(raw)?;
    if decoded.is_empty()
        || decoded.len() > MAX_DECODED_PATH_BYTES
        || has_unsafe_relative_pattern(&decoded)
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

    Ok((bytes, mime_type_for_static_asset(&decoded)))
}

/// Checks decoded relative path segments for traversal, backslash, colon, hidden names, or control bytes.
fn has_unsafe_relative_pattern(decoded: &str) -> bool {
    if decoded.contains('\\') || decoded.contains(':') || decoded.as_bytes().contains(&0) {
        return true;
    }
    for segment in decoded.split('/') {
        if segment.is_empty()
            || segment == "."
            || segment == ".."
            || segment.starts_with('.')
            || segment.bytes().any(|byte| byte < 0x20 || byte == 0x7F)
        {
            return true;
        }
    }
    false
}

/// Converts a single ASCII hex character byte to its nibble value (`0..=15`).
const fn hex_nibble(byte: u8) -> Option<u8> {
    match byte {
        b'0'..=b'9' => Some(byte - b'0'),
        b'a'..=b'f' => Some(byte - b'a' + 10),
        b'A'..=b'F' => Some(byte - b'A' + 10),
        _ => None,
    }
}

/// Maps static frontend asset extensions to safe `Content-Type` header values.
fn mime_type_for_static_asset(relative_path: &str) -> &'static str {
    let Some((_, extension)) = relative_path.rsplit_once('.') else {
        return "application/octet-stream";
    };
    if extension.eq_ignore_ascii_case("html") {
        "text/html; charset=utf-8"
    } else if extension.eq_ignore_ascii_case("js") || extension.eq_ignore_ascii_case("mjs") {
        "text/javascript; charset=utf-8"
    } else if extension.eq_ignore_ascii_case("css") {
        "text/css; charset=utf-8"
    } else if extension.eq_ignore_ascii_case("json") {
        "application/json; charset=utf-8"
    } else if extension.eq_ignore_ascii_case("svg") {
        "image/svg+xml"
    } else if extension.eq_ignore_ascii_case("png") {
        "image/png"
    } else if extension.eq_ignore_ascii_case("ico") {
        "image/x-icon"
    } else {
        "application/octet-stream"
    }
}

/// Percent-decodes raw URI bytes into UTF-8 while rejecting malformed escapes and null bytes.
fn percent_decode_utf8(raw: &str) -> Result<String, ServerError> {
    let bytes = raw.as_bytes();
    let mut output = Vec::with_capacity(bytes.len());
    let mut index: usize = 0;

    while index < bytes.len() {
        if bytes[index] == b'%' {
            let Some(high) = bytes.get(index + 1).copied().and_then(hex_nibble) else {
                return Err(ServerError::InvalidPathSegment);
            };
            let Some(low) = bytes.get(index + 2).copied().and_then(hex_nibble) else {
                return Err(ServerError::InvalidPathSegment);
            };
            let decoded_byte = (high << 4) | low;
            if decoded_byte == 0 {
                return Err(ServerError::InvalidPathSegment);
            }
            output.push(decoded_byte);
            index += 3;
        } else {
            output.push(bytes[index]);
            index += 1;
        }
    }

    String::from_utf8(output).map_err(|_| ServerError::InvalidPathSegment)
}
