// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Pure, zero-dependency HTTP `If-None-Match` (RFC 9110 weak comparison) and single byte-range
//! (`Range: bytes=...`) parsers shared by `stratomicon-protocol`, `stratomicon-app`, and `stratomicon-server`.

/// Default maximum byte length served in a single `206 Partial Content` response slice (2 MiB).
pub const MAX_HTTP_RANGE_CHUNK_BYTES: usize = 2 * 1024 * 1024;

/// Parsed outcome of a single RFC 9110 HTTP `Range: bytes=...` header against a resource of `total_size` bytes.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum ByteRangeResult {
    /// Header uses an unsupported unit, is syntactically invalid, or lists multiple ranges (`200 OK`).
    Ignore,
    /// Satisfiable inclusive byte range `[start, end]` where `start <= end < total_size` (`206 Partial Content`).
    Satisfied {
        /// Inclusive zero-based byte end offset (clamped to `max_chunk_bytes`).
        end: u64,
        /// Inclusive zero-based byte start offset.
        start: u64,
    },
    /// Well-formed single byte range falls outside `[0, total_size)` (`416 Range Not Satisfiable`).
    Unsatisfiable,
}

/// Evaluates an RFC 9110 `If-None-Match` header against `current_etag` using weak comparison
/// (stripping optional `W/` prefixes from both sides and honoring `*`).
#[must_use]
pub fn if_none_match_matches(raw_header: Option<&str>, current_etag: &str) -> bool {
    let Some(header_value) = raw_header.map(str::trim).filter(|value| !value.is_empty()) else {
        return false;
    };
    let current_opaque = current_etag.trim();
    let current_opaque = current_opaque.strip_prefix("W/").unwrap_or(current_opaque);
    if current_opaque.is_empty() {
        return false;
    }
    header_value.split(',').any(|candidate| {
        let trimmed = candidate.trim();
        if trimmed == "*" {
            return true;
        }
        let candidate_opaque = trimmed.strip_prefix("W/").unwrap_or(trimmed);
        candidate_opaque == current_opaque
    })
}

/// Parses a single RFC 9110 `Range: bytes=...` header against a resource of `total_size` bytes,
/// clamping any satisfied slice length to at most `max_chunk_bytes` (minimum 1 byte).
///
/// Multi-range lists (`bytes=0-10, 20-30`), non-`bytes` units, and malformed specs return
/// [`ByteRangeResult::Ignore`] so callers serve `200 OK` safely.
#[must_use]
pub fn parse_single_byte_range(
    raw_range: &str,
    total_size: u64,
    max_chunk_bytes: u64,
) -> ByteRangeResult {
    let trimmed = raw_range.trim();
    let Some((unit, raw_spec)) = trimmed.split_once('=') else {
        return ByteRangeResult::Ignore;
    };
    if !unit.trim().eq_ignore_ascii_case("bytes") {
        return ByteRangeResult::Ignore;
    }
    let spec = raw_spec.trim();
    if spec.is_empty() || spec.contains(',') {
        return ByteRangeResult::Ignore;
    }
    let Some((raw_start, raw_end)) = spec.split_once('-') else {
        return ByteRangeResult::Ignore;
    };
    if raw_end.contains('-') {
        return ByteRangeResult::Ignore;
    }

    let (start, unbounded_end) = match resolve_unclamped_bounds(raw_start, raw_end, total_size) {
        Ok(bounds) => bounds,
        Err(result) => return result,
    };

    let max_span = max_chunk_bytes.max(1);
    let max_end_for_chunk = start.saturating_add(max_span - 1);
    let end = unbounded_end.min(max_end_for_chunk).min(total_size - 1);
    ByteRangeResult::Satisfied { end, start }
}

/// Parses a strict ASCII unsigned decimal integer without signs or whitespace.
fn parse_strict_ascii_u64(raw: &str) -> Option<u64> {
    if raw.is_empty() || !raw.bytes().all(|byte| byte.is_ascii_digit()) {
        return None;
    }
    raw.parse::<u64>().ok()
}

/// Resolves raw inclusive `(start, end)` bounds before chunk-size clamping.
fn resolve_unclamped_bounds(
    raw_start: &str,
    raw_end: &str,
    total_size: u64,
) -> Result<(u64, u64), ByteRangeResult> {
    if raw_start.is_empty() {
        let Some(suffix_len) = parse_strict_ascii_u64(raw_end) else {
            return Err(ByteRangeResult::Ignore);
        };
        if total_size == 0 || suffix_len == 0 {
            return Err(ByteRangeResult::Unsatisfiable);
        }
        return Ok((total_size.saturating_sub(suffix_len), total_size - 1));
    }

    let Some(start) = parse_strict_ascii_u64(raw_start) else {
        return Err(ByteRangeResult::Ignore);
    };
    if raw_end.is_empty() {
        if total_size == 0 || start >= total_size {
            return Err(ByteRangeResult::Unsatisfiable);
        }
        return Ok((start, total_size - 1));
    }

    let Some(requested_end) = parse_strict_ascii_u64(raw_end) else {
        return Err(ByteRangeResult::Ignore);
    };
    if start > requested_end {
        return Err(ByteRangeResult::Ignore);
    }
    if total_size == 0 || start >= total_size {
        return Err(ByteRangeResult::Unsatisfiable);
    }
    Ok((start, requested_end.min(total_size - 1)))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn if_none_match_supports_strong_weak_lists_and_wildcard() {
        assert!(if_none_match_matches(Some("\"abc\""), "\"abc\""));
        assert!(if_none_match_matches(Some("W/\"abc\""), "\"abc\""));
        assert!(if_none_match_matches(Some("\"abc\""), "W/\"abc\""));
        assert!(if_none_match_matches(Some("W/\"abc\""), "W/\"abc\""));
        assert!(if_none_match_matches(
            Some("\"other\", W/\"abc\""),
            "W/\"abc\""
        ));
        assert!(if_none_match_matches(Some("*"), "\"anything\""));
        assert!(!if_none_match_matches(None, "\"abc\""));
        assert!(!if_none_match_matches(Some("   "), "\"abc\""));
        assert!(!if_none_match_matches(Some("\"def\""), "\"abc\""));
        assert!(!if_none_match_matches(Some("\"abc\""), ""));
    }

    #[test]
    fn parse_single_byte_range_handles_closed_open_suffix_clamping_and_invalid_inputs() {
        assert_eq!(
            parse_single_byte_range("bytes=0-99", 1_000, 1_024),
            ByteRangeResult::Satisfied { start: 0, end: 99 }
        );
        assert_eq!(
            parse_single_byte_range("BYTES=500-9999", 1_000, 1_024),
            ByteRangeResult::Satisfied {
                start: 500,
                end: 999
            }
        );
        assert_eq!(
            parse_single_byte_range("bytes=100-", 1_000, 256),
            ByteRangeResult::Satisfied {
                start: 100,
                end: 355
            }
        );
        assert_eq!(
            parse_single_byte_range("bytes=-128", 1_000, 1_024),
            ByteRangeResult::Satisfied {
                start: 872,
                end: 999
            }
        );
        assert_eq!(
            parse_single_byte_range("bytes=-5000", 1_000, 256),
            ByteRangeResult::Satisfied { start: 0, end: 255 }
        );
        assert_eq!(
            parse_single_byte_range("bytes=1000-1005", 1_000, 1_024),
            ByteRangeResult::Unsatisfiable
        );
        assert_eq!(
            parse_single_byte_range("bytes=0-0", 0, 1_024),
            ByteRangeResult::Unsatisfiable
        );
        assert_eq!(
            parse_single_byte_range("bytes=-0", 1_000, 1_024),
            ByteRangeResult::Unsatisfiable
        );
        for ignored in [
            "",
            "items=0-10",
            "bytes=0-10, 20-30",
            "bytes=20-10",
            "bytes=-",
            "bytes=abc-10",
            "bytes=+0-10",
            "bytes=0-1-2",
        ] {
            assert_eq!(
                parse_single_byte_range(ignored, 1_000, 1_024),
                ByteRangeResult::Ignore,
                "expected Ignore for `{ignored}`"
            );
        }
    }
}
