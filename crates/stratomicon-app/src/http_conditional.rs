// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Pure RFC 9110 conditional-request helpers (`IMF-fixdate` `Last-Modified` and HTTP-date
//! `If-Range`) shared across `protocol`, `ipc`, and `system_fs::grants` without circular imports.

use std::fs::Metadata;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use stratomicon_library::http;
use stratomicon_library::trim_http_ows;

/// Maximum Unix timestamp (`9999-12-31T23:59:59Z`) representable as a 4-digit RFC 9110 `IMF-fixdate`.
const MAX_IMF_FIXDATE_UNIX_SECS: u64 = 253_402_300_799;

/// Parsed RFC 9110 `If-Range` header state for resources validating HTTP-date `Last-Modified`.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) enum RawIfRangeHeader<'a> {
    /// Request carried no `If-Range` header.
    Absent,
    /// Request carried duplicate, oversized, empty, or invalid `If-Range` field bytes.
    Invalid,
    /// Request carried one bounded trimmed `If-Range` value.
    Present(&'a str),
}

/// Formats a [`SystemTime`] as an RFC 9110 Section 5.6.7 `IMF-fixdate`
/// (`Day, DD Mon YYYY HH:MM:SS GMT`), returning `None` for pre-epoch or >9999 timestamps.
#[must_use]
pub(crate) fn format_http_imf_fixdate(modified: SystemTime) -> Option<String> {
    let unix_seconds = modified.duration_since(UNIX_EPOCH).ok()?.as_secs();
    if unix_seconds > MAX_IMF_FIXDATE_UNIX_SECS {
        return None;
    }
    let unix_secs = i64::try_from(unix_seconds).ok()?;
    Some(http::format_http_imf_fixdate(unix_secs))
}

/// Formats a lightweight weak `ETag` validator (`W/"<mtime_hex>-<size_hex>"`) from file metadata
/// alongside its byte length.
#[must_use]
pub(crate) fn format_weak_etag_from_metadata(metadata: &Metadata) -> (String, u64) {
    let size_bytes = metadata.len();
    let mtime_ns = metadata
        .modified()
        .ok()
        .and_then(|modified| modified.duration_since(UNIX_EPOCH).ok())
        .map_or(0_u128, |duration| duration.as_nanos());
    (
        http::format_weak_mtime_etag(mtime_ns, size_bytes),
        size_bytes,
    )
}

/// Evaluates an RFC 9110 Section 13.1.5 HTTP-date `If-Range` validator against `modified` and its
/// formatted `last_modified` string, enforcing RFC 9110 Section 8.8.2.2's `>= 1s` age guard.
#[must_use]
pub(crate) fn matches_http_date_if_range(
    raw_if_range: &str,
    modified: Option<SystemTime>,
    last_modified: Option<&str>,
    now: SystemTime,
) -> bool {
    let (Some(modified_time), Some(expected_date)) = (modified, last_modified) else {
        return false;
    };
    let Ok(age) = now.duration_since(modified_time) else {
        return false;
    };
    if age < Duration::from_secs(1) {
        return false;
    }
    trim_http_ows(raw_if_range) == expected_date
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn http_imf_fixdate_and_if_range_age_guard_follow_rfc9110() {
        assert_eq!(
            format_http_imf_fixdate(UNIX_EPOCH).as_deref(),
            Some("Thu, 01 Jan 1970 00:00:00 GMT")
        );
        let modified = UNIX_EPOCH + Duration::from_secs(1_700_000_000);
        let formatted = format_http_imf_fixdate(modified).expect("format timestamp");
        assert!(!matches_http_date_if_range(
            &formatted,
            Some(modified),
            Some(&formatted),
            modified + Duration::from_millis(999),
        ));
        assert!(matches_http_date_if_range(
            &format!(" {formatted}\t"),
            Some(modified),
            Some(&formatted),
            modified + Duration::from_secs(1),
        ));
        assert!(format_http_imf_fixdate(
            UNIX_EPOCH + Duration::from_secs(MAX_IMF_FIXDATE_UNIX_SECS)
        )
        .is_some());
        assert!(format_http_imf_fixdate(
            UNIX_EPOCH + Duration::from_secs(MAX_IMF_FIXDATE_UNIX_SECS + 1)
        )
        .is_none());
    }

    #[test]
    fn weak_etag_from_metadata_delegates_to_canonical_hex_formatter() {
        let temp_path = std::env::temp_dir().join(format!(
            "stratomicon-http-cond-etag-{}.bin",
            std::process::id()
        ));
        std::fs::write(&temp_path, b"hello-etag").expect("write temp file");
        let metadata = std::fs::symlink_metadata(&temp_path).expect("read metadata");
        let expected_ns = metadata
            .modified()
            .ok()
            .and_then(|modified| modified.duration_since(UNIX_EPOCH).ok())
            .map_or(0_u128, |duration| duration.as_nanos());
        let (etag, size_bytes) = format_weak_etag_from_metadata(&metadata);
        let _ = std::fs::remove_file(&temp_path);

        assert_eq!(size_bytes, 10);
        assert_eq!(etag, http::format_weak_mtime_etag(expected_ns, 10));
        assert!(etag.starts_with("W/\"") && etag.ends_with("-a\""));
    }
}
