// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Pure, zero-dependency RFC 9110 HTTP header parsers (`If-None-Match`, byte `Range`,
//! `Content-Type`, `Accept`, field-value validation, and Base64 sentinel decoding) shared by
//! `stratomicon-protocol`, `stratomicon-app`, and `stratomicon-server`.

use std::borrow::Cow;
use std::cmp::Ordering;
use std::error::Error;
use std::fmt::{Display, Formatter, Result as FmtResult};

use crate::base64::decode_base64_strict;
use crate::time::{civil_from_days, SECONDS_PER_DAY};

/// Strict sandbox Content-Security-Policy header value applied to untrusted active documents
/// (`HTML`, `XHTML`, `SVG`, and `XML`) served over HTTP or plugin sandbox routes.
pub const ACTIVE_DOCUMENT_SANDBOX_CSP: &str = "sandbox; default-src 'none'";

/// Default maximum byte length served in a single `206 Partial Content` response slice (2 MiB).
pub const MAX_HTTP_RANGE_CHUNK_BYTES: usize = 2 * 1024 * 1024;

/// Exact lowercase prefix introducing an RFC 4648 Base64-encoded HTTP header sentinel.
const BASE64_SENTINEL_PREFIX: &str = "=?base64?";

/// Exact closing delimiter terminating an RFC 4648 Base64-encoded HTTP header sentinel.
const BASE64_SENTINEL_SUFFIX: &str = "?=";

/// Three-letter English month abbreviations defined by RFC 9110 Section 5.6.7 `IMF-fixdate`.
const IMF_MONTHS: [&str; 12] = [
    "Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec",
];

/// Three-letter English weekday abbreviations defined by RFC 9110 Section 5.6.7 `IMF-fixdate`.
const IMF_WEEKDAYS: [&str; 7] = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

/// Maximum integer quality weight (`1.000` scaled by `1000`) for RFC 9110 `Accept` matching.
const MAX_ACCEPT_QUALITY_MILLIS: u16 = 1000;

/// Maximum Unix timestamp representable as a 4-digit RFC 9110 `IMF-fixdate` (`9999-12-31 23:59:59 GMT`).
const MAX_IMF_FIXDATE_UNIX_SECS: i64 = 253_402_300_799;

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

/// Typed failure returned by [`decode_base64_header_sentinel`].
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum HeaderSentinelError {
    /// Raw header contained a byte outside RFC 9110 field-value characters (`0x09`, `0x20..=0x7E`).
    InvalidCharacters,
    /// Header began with `=?base64?` but failed delimiter, RFC 4648 Base64, or UTF-8 validation.
    MalformedSentinel,
    /// Raw header exceeded the caller-supplied byte length limit.
    ValueTooLarge,
}

impl Display for HeaderSentinelError {
    fn fmt(&self, formatter: &mut Formatter<'_>) -> FmtResult {
        let message = match self {
            Self::InvalidCharacters => "HTTP header value contains forbidden bytes.",
            Self::MalformedSentinel => "HTTP header Base64 sentinel encoding is malformed.",
            Self::ValueTooLarge => "HTTP header value exceeds the maximum permitted byte length.",
        };
        formatter.write_str(message)
    }
}

impl Error for HeaderSentinelError {}

/// Best matched RFC 9110 `Accept` specificity and quality weight for `application/json`.
#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
struct AcceptMatchState {
    quality: u16,
    specificity: u8,
}

impl AcceptMatchState {
    /// Updates the winning match using RFC 9110 specificity precedence (and max `q` on ties).
    fn record(&mut self, specificity: u8, quality: u16) {
        if specificity > self.specificity {
            self.specificity = specificity;
            self.quality = quality;
        } else if specificity == self.specificity && quality > self.quality {
            self.quality = quality;
        }
    }
}

/// Evaluates one or more RFC 9110 `Accept` header values and returns true when `application/json`
/// is acceptable (`q > 0`).
///
/// An empty slice represents an omitted `Accept` header, which accepts any representation per
/// RFC 9110 Section 12.5.1. Any header value containing forbidden RFC 9110 field bytes causes
/// immediate rejection. More-specific ranges (`application/json`) override wildcards
/// (`application/*`, `*/*`), including explicit `q=0` exclusions.
#[must_use]
pub fn accepts_json_media_type(accept_headers: &[&str]) -> bool {
    if accept_headers.is_empty() {
        return true;
    }

    let mut matched = AcceptMatchState::default();
    for &header_value in accept_headers {
        if !is_valid_http_field_value(header_value.as_bytes()) {
            return false;
        }
        evaluate_accept_header_value(header_value, &mut matched);
    }
    matched.specificity > 0 && matched.quality > 0
}

/// Validates RFC 9110 field characters and length bounds, then decodes an optional
/// `=?base64?<RFC4648-UTF-8>?=` sentinel header value without allocating on plain ASCII values.
///
/// # Errors
///
/// Returns [`HeaderSentinelError`] when `raw` exceeds `max_header_bytes`, contains forbidden
/// bytes, or starts with exact lowercase `=?base64?` with malformed framing, Base64, or UTF-8.
pub fn decode_base64_header_sentinel(
    raw: &[u8],
    max_header_bytes: usize,
) -> Result<Cow<'_, str>, HeaderSentinelError> {
    if raw.len() > max_header_bytes {
        return Err(HeaderSentinelError::ValueTooLarge);
    }
    if !is_valid_http_field_value(raw) {
        return Err(HeaderSentinelError::InvalidCharacters);
    }
    let text = std::str::from_utf8(raw).map_err(|_| HeaderSentinelError::InvalidCharacters)?;
    let trimmed = trim_http_ows(text);

    let Some(after_prefix) = trimmed.strip_prefix(BASE64_SENTINEL_PREFIX) else {
        return Ok(Cow::Borrowed(trimmed));
    };
    let Some(base64_body) = after_prefix.strip_suffix(BASE64_SENTINEL_SUFFIX) else {
        return Err(HeaderSentinelError::MalformedSentinel);
    };
    let decoded_bytes = decode_base64_strict(base64_body, max_header_bytes)
        .map_err(|_| HeaderSentinelError::MalformedSentinel)?;
    let decoded_text =
        String::from_utf8(decoded_bytes).map_err(|_| HeaderSentinelError::MalformedSentinel)?;
    Ok(Cow::Owned(decoded_text))
}

/// Formats signed Unix epoch seconds as an RFC 9110 Section 5.6.7 `IMF-fixdate`
/// (`Day, DD Mon YYYY HH:MM:SS GMT`), clamping negative timestamps to the Unix epoch
/// (`1970-01-01 00:00:00 GMT`) and out-of-range timestamps to `9999-12-31 23:59:59 GMT`.
#[must_use]
pub fn format_http_imf_fixdate(unix_secs: i64) -> String {
    let clamped = unix_secs.clamp(0, MAX_IMF_FIXDATE_UNIX_SECS);
    let days = clamped / SECONDS_PER_DAY;
    let seconds_in_day = clamped % SECONDS_PER_DAY;
    let (year, month, day) = civil_from_days(days);
    let weekday_index = usize::try_from((days + 4).rem_euclid(7)).unwrap_or(0);
    let month_index = usize::from(month).saturating_sub(1);
    let weekday = IMF_WEEKDAYS.get(weekday_index).copied().unwrap_or("Thu");
    let month_name = IMF_MONTHS.get(month_index).copied().unwrap_or("Jan");
    let hour = seconds_in_day / 3_600;
    let minute = (seconds_in_day % 3_600) / 60;
    let second = seconds_in_day % 60;
    format!("{weekday}, {day:02} {month_name} {year:04} {hour:02}:{minute:02}:{second:02} GMT")
}

/// Formats a lightweight RFC 9110 weak entity-tag validator (`W/"<mtime_ns_hex>-<size_hex>"`)
/// from Unix modification timestamp nanoseconds and file byte length.
#[must_use]
pub fn format_weak_mtime_etag(mtime_ns: u128, size_bytes: u64) -> String {
    format!("W/\"{mtime_ns:x}-{size_bytes:x}\"")
}

/// Evaluates an RFC 9110 `If-None-Match` header against `current_etag` using weak comparison
/// (stripping optional `W/` prefixes from both sides and honoring standalone `*`).
#[must_use]
pub fn if_none_match_matches(raw_header: Option<&str>, current_etag: &str) -> bool {
    let Some(header_value) = raw_header
        .map(trim_http_ows)
        .filter(|value| !value.is_empty() && is_valid_http_field_value(value.as_bytes()))
    else {
        return false;
    };
    let current_trimmed = trim_http_ows(current_etag);
    if current_trimmed.is_empty() || !is_valid_http_field_value(current_trimmed.as_bytes()) {
        return false;
    }
    let current_opaque = current_trimmed
        .strip_prefix("W/")
        .unwrap_or(current_trimmed);
    if !is_valid_opaque_etag(current_opaque) {
        return false;
    }
    if header_value == "*" {
        return true;
    }

    let mut remainder = Some(header_value);
    while let Some(current) = remainder {
        let (candidate, next) = split_etag_list_item(current);
        remainder = next;
        let trimmed = trim_http_ows(candidate);
        let candidate_opaque = trimmed.strip_prefix("W/").unwrap_or(trimmed);
        if is_valid_opaque_etag(candidate_opaque) && candidate_opaque == current_opaque {
            return true;
        }
    }
    false
}

/// Evaluates an RFC 9110 Section 13.1.5 `If-Range` entity-tag against `current_etag` using
/// strong comparison (Section 8.8.3.2), returning `true` only when both validators are valid
/// strong quoted entity-tags (no `W/` prefix) with identical bytes.
#[must_use]
pub fn if_range_matches_strong(raw_header: &str, current_etag: &str) -> bool {
    if !is_valid_http_field_value(raw_header.as_bytes())
        || !is_valid_http_field_value(current_etag.as_bytes())
    {
        return false;
    }
    let header_trimmed = trim_http_ows(raw_header);
    let current_trimmed = trim_http_ows(current_etag);
    is_valid_opaque_etag(header_trimmed)
        && is_valid_opaque_etag(current_trimmed)
        && header_trimmed == current_trimmed
}

/// Returns true when `mime` identifies an active HTML, XHTML, SVG, or XML document media type
/// (`text/html`, `application/xhtml+xml`, `image/svg+xml`, `text/xml`, `application/xml`, or
/// any valid `type/subtype` with a `+xml` or `+html` structured syntax suffix), matching ASCII
/// case-insensitively while ignoring optional `;` parameters and surrounding whitespace.
///
/// Executable JavaScript and `ECMAScript` script assets are classified separately by
/// [`is_executable_javascript_mime`] so verified plugin ES modules are preserved without
/// document sandboxing while untrusted routes downgrade them via [`safe_untrusted_file_mime`].
#[must_use]
pub fn is_active_document_mime(mime: &str) -> bool {
    let essence = mime.split(';').next().map_or("", str::trim);
    let Some((media_type, media_subtype)) = essence.split_once('/') else {
        return false;
    };
    if !is_rfc9110_token(media_type) || !is_rfc9110_token(media_subtype) {
        return false;
    }
    if essence.eq_ignore_ascii_case("text/html")
        || essence.eq_ignore_ascii_case("application/xhtml+xml")
        || essence.eq_ignore_ascii_case("image/svg+xml")
        || essence.eq_ignore_ascii_case("text/xml")
        || essence.eq_ignore_ascii_case("application/xml")
    {
        return true;
    }
    if let Some((prefix, suffix)) = media_subtype.rsplit_once('+') {
        return !prefix.is_empty()
            && (suffix.eq_ignore_ascii_case("xml") || suffix.eq_ignore_ascii_case("html"));
    }
    false
}

/// Returns true when `mime_type` identifies an executable JavaScript or `ECMAScript` media type
/// (`text/javascript`, `application/javascript`, `application/x-javascript`, `text/ecmascript`,
/// or `application/ecmascript`), matching ASCII case-insensitively while ignoring optional `;`
/// parameters and surrounding whitespace.
#[must_use]
pub fn is_executable_javascript_mime(mime_type: &str) -> bool {
    let essence = mime_type.split(';').next().map_or("", str::trim);
    essence.eq_ignore_ascii_case("text/javascript")
        || essence.eq_ignore_ascii_case("application/javascript")
        || essence.eq_ignore_ascii_case("application/x-javascript")
        || essence.eq_ignore_ascii_case("text/ecmascript")
        || essence.eq_ignore_ascii_case("application/ecmascript")
}

/// Returns true when `raw_content_type` is an RFC 9110 `application/json` media type with
/// optional valid parameters and, if a `charset` parameter is present, case-insensitive `utf-8`.
#[must_use]
pub fn is_json_content_type(raw_content_type: &str) -> bool {
    let trimmed = trim_http_ows(raw_content_type);
    if trimmed.is_empty() || !is_valid_http_field_value(trimmed.as_bytes()) {
        return false;
    }

    let (media_type, mut remainder) = split_unquoted_delimiter(trimmed, b';');
    if !trim_http_ows(media_type).eq_ignore_ascii_case("application/json") {
        return false;
    }

    let mut seen_charset = false;
    while let Some(rest) = remainder {
        let (parameter, next) = split_unquoted_delimiter(rest, b';');
        remainder = next;
        if !validate_json_content_type_parameter(parameter, &mut seen_charset) {
            return false;
        }
    }
    true
}

/// Returns true iff every byte in `raw` is a legal RFC 9110 visible ASCII or whitespace field byte
/// (`0x09` HTAB, `0x20` SP, or `0x21..=0x7E` VCHAR).
#[must_use]
pub fn is_valid_http_field_value(raw: &[u8]) -> bool {
    raw.iter()
        .all(|&byte| byte == b'\t' || (0x20..=0x7E).contains(&byte))
}

/// Returns true when `raw_value` is a well-formed RFC 9110 Section 8.8.3 strong entity-tag
/// (`"..."` without a `W/` weak indicator) after trimming optional whitespace.
#[must_use]
pub fn is_valid_strong_etag(raw_value: &str) -> bool {
    is_valid_http_field_value(raw_value.as_bytes())
        && is_valid_opaque_etag(trim_http_ows(raw_value))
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
    if !is_valid_http_field_value(raw_range.as_bytes()) {
        return ByteRangeResult::Ignore;
    }
    let trimmed = trim_http_ows(raw_range);
    let Some((unit, raw_spec)) = trimmed.split_once('=') else {
        return ByteRangeResult::Ignore;
    };
    if !trim_http_ows(unit).eq_ignore_ascii_case("bytes") {
        return ByteRangeResult::Ignore;
    }
    let spec = trim_http_ows(raw_spec);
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

/// Downgrades executable JavaScript or `ECMAScript` MIME types to `"text/plain; charset=utf-8"` so
/// untrusted user files cannot execute as scripts, returning all other MIME types unchanged.
#[must_use]
pub fn safe_untrusted_file_mime(mime_type: &str) -> &str {
    if is_executable_javascript_mime(mime_type) {
        "text/plain; charset=utf-8"
    } else {
        mime_type
    }
}

/// Trims leading and trailing RFC 9110 optional whitespace (`SP` `0x20` and `HTAB` `0x09`).
#[must_use]
pub fn trim_http_ows(raw: &str) -> &str {
    raw.trim_matches([' ', '\t'])
}

/// Compares two non-empty ASCII unsigned decimal strings numerically without `u64` overflow.
fn compare_ascii_decimals(left: &str, right: &str) -> Ordering {
    let left_trimmed = left.trim_start_matches('0');
    let right_trimmed = right.trim_start_matches('0');
    left_trimmed
        .len()
        .cmp(&right_trimmed.len())
        .then_with(|| left_trimmed.as_bytes().cmp(right_trimmed.as_bytes()))
}

/// Evaluates all comma-separated media ranges in a single `Accept` header value.
fn evaluate_accept_header_value(header_value: &str, matched: &mut AcceptMatchState) {
    let mut remainder = Some(header_value);
    while let Some(current) = remainder {
        let (entry, next) = split_unquoted_delimiter(current, b',');
        remainder = next;
        evaluate_accept_media_range(entry, matched);
    }
}

/// Evaluates one RFC 9110 media range entry (`type/subtype; param=...; q=...`) for `application/json`.
fn evaluate_accept_media_range(raw_entry: &str, matched: &mut AcceptMatchState) {
    let trimmed = trim_http_ows(raw_entry);
    if trimmed.is_empty() {
        return;
    }

    let (raw_media_range, parameters) = split_unquoted_delimiter(trimmed, b';');
    let base_specificity = match_json_media_range_specificity(trim_http_ows(raw_media_range));
    if base_specificity == 0 {
        return;
    }

    let Some((specificity, quality)) = parse_accept_parameters(base_specificity, parameters) else {
        return;
    };
    matched.record(specificity, quality);
}

/// Returns true when `raw` is a non-empty RFC 9110 `1*DIGIT` ASCII decimal integer.
fn is_ascii_digits(raw: &str) -> bool {
    !raw.is_empty() && raw.bytes().all(|byte| byte.is_ascii_digit())
}

/// Returns true when `raw` is a non-empty RFC 9110 HTTP token (`1*tchar`).
fn is_rfc9110_token(raw: &str) -> bool {
    !raw.is_empty()
        && raw.bytes().all(|byte| {
            byte.is_ascii_alphanumeric()
                || matches!(
                    byte,
                    b'!' | b'#'
                        | b'$'
                        | b'%'
                        | b'&'
                        | b'\''
                        | b'*'
                        | b'+'
                        | b'-'
                        | b'.'
                        | b'^'
                        | b'_'
                        | b'`'
                        | b'|'
                        | b'~'
                )
        })
}

/// Returns true when `opaque` is a well-formed RFC 9110 Section 8.8.3 quoted `opaque-tag`.
fn is_valid_opaque_etag(opaque: &str) -> bool {
    let Some(inner) = opaque
        .strip_prefix('"')
        .and_then(|rest| rest.strip_suffix('"'))
    else {
        return false;
    };
    inner
        .bytes()
        .all(|byte| byte == 0x21 || (0x23..=0x7E).contains(&byte))
}

/// Returns RFC 9110 specificity for `application/json` (`3` exact, `2` `application/*`, `1` `*/*`, `0` none).
fn match_json_media_range_specificity(media_range: &str) -> u8 {
    let Some((media_type, media_subtype)) = media_range.split_once('/') else {
        return 0;
    };
    if media_type.eq_ignore_ascii_case("application") && media_subtype.eq_ignore_ascii_case("json")
    {
        return 3;
    }
    if media_type.eq_ignore_ascii_case("application") && media_subtype == "*" {
        return 2;
    }
    if media_type == "*" && media_subtype == "*" {
        return 1;
    }
    0
}

/// Validates RFC 9110 media-range parameters, single `q` weight, and `accept-ext` parameters.
fn parse_accept_parameters(base_specificity: u8, mut remainder: Option<&str>) -> Option<(u8, u16)> {
    let mut specificity = base_specificity * 2;
    let mut quality = MAX_ACCEPT_QUALITY_MILLIS;
    let mut seen_q = false;
    let mut seen_charset = false;

    while let Some(rest) = remainder {
        let (parameter, next) = split_unquoted_delimiter(rest, b';');
        remainder = next;
        let trimmed = trim_http_ows(parameter);
        if trimmed.is_empty() {
            continue;
        }
        if seen_q {
            if !validate_accept_extension_parameter(trimmed) {
                return None;
            }
            continue;
        }
        let (name, value) = trimmed.split_once('=')?;
        if name.eq_ignore_ascii_case("q") {
            quality = parse_rfc9110_qvalue(value)?;
            seen_q = true;
            continue;
        }
        if !validate_accept_media_parameter(name, value, &mut seen_charset) {
            return None;
        }
        specificity = base_specificity * 2 + 1;
    }
    Some((specificity, quality))
}

/// Parses an RFC 9110 `qvalue` (`0(\.[0-9]{0,3})?` or `1(\.0{0,3})?`) into fixed-point `0..=1000`.
fn parse_rfc9110_qvalue(raw: &str) -> Option<u16> {
    if raw == "1" {
        return Some(MAX_ACCEPT_QUALITY_MILLIS);
    }
    if let Some(fraction) = raw.strip_prefix("1.") {
        if fraction.len() <= 3 && fraction.bytes().all(|byte| byte == b'0') {
            return Some(MAX_ACCEPT_QUALITY_MILLIS);
        }
        return None;
    }
    if raw == "0" {
        return Some(0);
    }
    let fraction = raw.strip_prefix("0.")?;
    if fraction.len() > 3 || !fraction.bytes().all(|byte| byte.is_ascii_digit()) {
        return None;
    }
    let mut scaled: u16 = 0;
    let mut multiplier: u16 = 100;
    for byte in fraction.bytes() {
        scaled += u16::from(byte - b'0') * multiplier;
        multiplier /= 10;
    }
    Some(scaled)
}

/// Resolves raw inclusive `(start, end)` bounds before chunk-size clamping.
fn resolve_unclamped_bounds(
    raw_start: &str,
    raw_end: &str,
    total_size: u64,
) -> Result<(u64, u64), ByteRangeResult> {
    if raw_start.is_empty() {
        if !is_ascii_digits(raw_end) {
            return Err(ByteRangeResult::Ignore);
        }
        let normalized_suffix = raw_end.trim_start_matches('0');
        if total_size == 0 || normalized_suffix.is_empty() {
            return Err(ByteRangeResult::Unsatisfiable);
        }
        let start = normalized_suffix
            .parse::<u64>()
            .map_or(0, |suffix_length| total_size.saturating_sub(suffix_length));
        return Ok((start, total_size - 1));
    }

    if !is_ascii_digits(raw_start) {
        return Err(ByteRangeResult::Ignore);
    }
    if raw_end.is_empty() {
        let Ok(start) = raw_start.parse::<u64>() else {
            return Err(ByteRangeResult::Unsatisfiable);
        };
        if total_size == 0 || start >= total_size {
            return Err(ByteRangeResult::Unsatisfiable);
        }
        return Ok((start, total_size - 1));
    }

    if !is_ascii_digits(raw_end) || compare_ascii_decimals(raw_start, raw_end) == Ordering::Greater
    {
        return Err(ByteRangeResult::Ignore);
    }
    let Ok(start) = raw_start.parse::<u64>() else {
        return Err(ByteRangeResult::Unsatisfiable);
    };
    if total_size == 0 || start >= total_size {
        return Err(ByteRangeResult::Unsatisfiable);
    }
    let end = raw_end
        .parse::<u64>()
        .map_or(total_size - 1, |requested_end| {
            requested_end.min(total_size - 1)
        });
    Ok((start, end))
}

/// Splits an RFC 9110 `#entity-tag` list at the first `,` outside `DQUOTE` opaque-tags.
///
/// Per RFC 9110 Section 8.8.3, `\` inside `opaque-tag` is an ordinary `etagc` byte with no
/// escape semantics.
fn split_etag_list_item(input: &str) -> (&str, Option<&str>) {
    let bytes = input.as_bytes();
    let mut in_quotes = false;
    for (index, &byte) in bytes.iter().enumerate() {
        if byte == b'"' {
            in_quotes = !in_quotes;
        } else if !in_quotes && byte == b',' {
            let head = input.get(..index).unwrap_or(input);
            let tail = input.get(index + 1..).unwrap_or_default();
            return (head, Some(tail));
        }
    }
    (input, None)
}

/// Splits `input` at the first occurrence of ASCII `delimiter` outside RFC 9110 quoted strings.
fn split_unquoted_delimiter(input: &str, delimiter: u8) -> (&str, Option<&str>) {
    let bytes = input.as_bytes();
    let mut in_quotes = false;
    let mut escaped = false;
    for (index, &byte) in bytes.iter().enumerate() {
        if escaped {
            escaped = false;
            continue;
        }
        if in_quotes {
            if byte == b'\\' {
                escaped = true;
            } else if byte == b'"' {
                in_quotes = false;
            }
            continue;
        }
        if byte == b'"' {
            in_quotes = true;
        } else if byte == delimiter {
            let head = input.get(..index).unwrap_or(input);
            let tail = input.get(index + 1..).unwrap_or_default();
            return (head, Some(tail));
        }
    }
    (input, None)
}

/// Extracts an unquoted RFC 9110 token or unescapes a valid RFC 9110 Section 5.6.4 quoted string.
fn unquote_http_parameter_value(raw_value: &str) -> Option<Cow<'_, str>> {
    let Some(after_open) = raw_value.strip_prefix('"') else {
        return is_rfc9110_token(raw_value).then_some(Cow::Borrowed(raw_value));
    };
    let inner = after_open.strip_suffix('"')?;
    if !inner.as_bytes().contains(&b'\\') {
        let valid_qdtext = inner
            .bytes()
            .all(|byte| byte != b'"' && (byte == b'\t' || (0x20..=0x7E).contains(&byte)));
        return valid_qdtext.then_some(Cow::Borrowed(inner));
    }

    let mut unescaped = String::with_capacity(inner.len());
    let mut escaped = false;
    for byte in inner.bytes() {
        let is_field_byte = byte == b'\t' || (0x20..=0x7E).contains(&byte);
        if escaped {
            if !is_field_byte {
                return None;
            }
            unescaped.push(char::from(byte));
            escaped = false;
        } else if byte == b'\\' {
            escaped = true;
        } else if byte == b'"' || !is_field_byte {
            return None;
        } else {
            unescaped.push(char::from(byte));
        }
    }
    (!escaped).then_some(Cow::Owned(unescaped))
}

/// Validates a single RFC 9110 Section 12.5.1 `accept-ext` parameter following `q=...`.
fn validate_accept_extension_parameter(trimmed: &str) -> bool {
    if let Some((name, value)) = trimmed.split_once('=') {
        if name.eq_ignore_ascii_case("q") || !is_rfc9110_token(name) {
            return false;
        }
        return unquote_http_parameter_value(value).is_some();
    }
    is_rfc9110_token(trimmed) && !trimmed.eq_ignore_ascii_case("q")
}

/// Validates a pre-`q` media-range parameter against the server's UTF-8 `application/json` output.
fn validate_accept_media_parameter(name: &str, value: &str, seen_charset: &mut bool) -> bool {
    if !is_rfc9110_token(name) {
        return false;
    }
    let Some(unquoted) = unquote_http_parameter_value(value) else {
        return false;
    };
    if name.eq_ignore_ascii_case("charset") {
        if *seen_charset {
            return false;
        }
        *seen_charset = true;
        return unquoted.eq_ignore_ascii_case("utf-8");
    }
    false
}

/// Validates a single `; name=value` parameter on an `application/json` `Content-Type` header.
fn validate_json_content_type_parameter(raw_parameter: &str, seen_charset: &mut bool) -> bool {
    let trimmed = trim_http_ows(raw_parameter);
    if trimmed.is_empty() {
        return true;
    }
    let Some((name, value)) = trimmed.split_once('=') else {
        return false;
    };
    if !is_rfc9110_token(name) {
        return false;
    }
    let Some(unquoted_value) = unquote_http_parameter_value(value) else {
        return false;
    };
    if name.eq_ignore_ascii_case("charset") {
        if *seen_charset {
            return false;
        }
        *seen_charset = true;
        return unquoted_value.eq_ignore_ascii_case("utf-8");
    }
    true
}

#[cfg(test)]
mod tests {
    use std::borrow::Cow;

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

        // Quoted ETags containing commas must not split inside quotes or trigger wildcard `*`.
        assert!(if_none_match_matches(Some("\"a,b\""), "\"a,b\""));
        assert!(if_none_match_matches(Some("W/\"a,b\""), "\"a,b\""));
        assert!(if_none_match_matches(
            Some("\"other\", \"a,b\", \"third\""),
            "\"a,b\""
        ));
        assert!(if_none_match_matches(Some(" \t\"a,b\"\t "), "\"a,b\""));
        assert!(!if_none_match_matches(Some("\"a,*,b\""), "\"other\""));
        assert!(!if_none_match_matches(Some("W/\"a,*,b\""), "\"other\""));
        assert!(!if_none_match_matches(
            Some("\"first\", \"a,*,b\""),
            "\"other\""
        ));
        assert!(if_none_match_matches(Some("\"a,*,b\""), "\"a,*,b\""));

        // CR/LF and other non-OWS control bytes must be rejected.
        for bad_header in [
            "\"abc\"\r\n",
            "\r\n\"abc\"",
            "*\r\n",
            "\n*",
            "\"abc\", \"bad\r\n\"",
            "\"abc\"\n",
        ] {
            assert!(
                !if_none_match_matches(Some(bad_header), "\"abc\""),
                "expected rejection for If-None-Match `{bad_header:?}`"
            );
        }
    }

    #[test]
    fn if_range_matches_strong_enforces_rfc9110_strong_comparison() {
        assert!(is_valid_strong_etag("\"abc\""));
        assert!(is_valid_strong_etag(" \t\"abc\"\t "));
        assert!(!is_valid_strong_etag("W/\"abc\""));
        assert!(!is_valid_strong_etag("*"));
        assert!(!is_valid_strong_etag("Wed, 21 Oct 2026 07:28:00 GMT"));
        assert!(!is_valid_strong_etag("\"abc\"\r\n"));

        assert!(if_range_matches_strong("\"abc\"", "\"abc\""));
        assert!(if_range_matches_strong(" \t\"abc\"\t ", "\"abc\""));
        assert!(!if_range_matches_strong("\"def\"", "\"abc\""));
        assert!(!if_range_matches_strong("W/\"abc\"", "\"abc\""));
        assert!(!if_range_matches_strong("\"abc\"", "W/\"abc\""));
        assert!(!if_range_matches_strong("W/\"abc\"", "W/\"abc\""));
        assert!(!if_range_matches_strong("*", "\"abc\""));
        assert!(!if_range_matches_strong(
            "Wed, 21 Oct 2026 07:28:00 GMT",
            "\"abc\""
        ));
        assert!(!if_range_matches_strong("\"abc\"\r\n", "\"abc\""));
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
        assert_eq!(
            parse_single_byte_range(" \tbytes=0-99\t ", 1_000, 1_024),
            ByteRangeResult::Satisfied { start: 0, end: 99 }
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
            "bytes=0-10\r\n",
            "\r\nbytes=0-10",
            "bytes\r=0-10",
            "bytes=\n0-10",
            "bytes=0-\n",
            "bytes=0-10\x0b",
        ] {
            assert_eq!(
                parse_single_byte_range(ignored, 1_000, 1_024),
                ByteRangeResult::Ignore,
                "expected Ignore for `{ignored}`"
            );
        }
    }

    #[test]
    fn http_field_value_and_ows_trimming_enforce_rfc_9110_boundaries() {
        assert!(is_valid_http_field_value(b""));
        assert!(is_valid_http_field_value(b" \t2026-07-28 !~ "));
        for invalid in [
            b"bad\rvalue".as_slice(),
            b"bad\nvalue".as_slice(),
            b"bad\0value".as_slice(),
            b"bad\x7fvalue".as_slice(),
            "utf8-ü".as_bytes(),
        ] {
            assert!(
                !is_valid_http_field_value(invalid),
                "expected invalid RFC 9110 field value for `{invalid:?}`"
            );
        }
        assert_eq!(trim_http_ows(" \t tools/list \t "), "tools/list");
        assert_eq!(trim_http_ows("\r\ntools/list\n"), "\r\ntools/list\n");
    }

    #[test]
    fn json_content_type_and_accept_negotiation_follow_rfc_9110_rules() {
        for valid in [
            "application/json",
            "APPLICATION/JSON",
            "application/json; charset=utf-8",
            "application/json; charset=\"UTF-8\"",
            "application/json; charset=\"utf\\-8\"",
            "application/json; profile=\"https://example.com/a\\\"b\"",
            "application/json; note=\"a\\\\b\"",
            "application/json ; version=1 ; CHARSET=utf-8",
        ] {
            assert!(
                is_json_content_type(valid),
                "expected JSON content type for `{valid}`"
            );
        }
        for invalid in [
            "",
            "text/plain",
            "application/json-patch+json",
            "application/json; charset=latin1",
            "application/json; charset=\"iso-8859-1\"",
            "application/json; charset=utf-8; charset=UTF-8",
            "application/json; charset = utf-8",
            "application/json; charset = \"utf-8\"",
            "application/json; version = 1",
            "application/json; charset=",
            "application/json; =utf-8",
            "application/json; charset=\"utf-8",
            "application/json; note=\"trailing\\",
        ] {
            assert!(
                !is_json_content_type(invalid),
                "expected rejection for content type `{invalid}`"
            );
        }

        assert!(accepts_json_media_type(&[]));
        assert!(accepts_json_media_type(&[
            "application/json, text/event-stream"
        ]));
        assert!(accepts_json_media_type(&[
            "text/event-stream",
            "application/json"
        ]));
        assert!(accepts_json_media_type(&["application/json"]));
        assert!(accepts_json_media_type(&[
            "application/json; charset=utf-8"
        ]));
        assert!(accepts_json_media_type(&[
            "application/json; charset=\"utf\\-8\"; q=0.5"
        ]));
        assert!(accepts_json_media_type(&["application/*"]));
        assert!(accepts_json_media_type(&["*/*"]));
        assert!(accepts_json_media_type(&[
            "text/plain;q=0.9, application/json;q=0.1"
        ]));
        assert!(accepts_json_media_type(&[
            "application/json;q=0.5;p=\"a,b\""
        ]));
        assert!(accepts_json_media_type(&["application/json;q=0.5;ext"]));
        assert!(accepts_json_media_type(&[
            "application/json;q=0, application/json;q=0.5"
        ]));

        for rejected in [
            vec![""],
            vec!["text/plain"],
            vec!["text/event-stream"],
            vec!["application/xml, text/event-stream"],
            vec!["application/json;q=0"],
            vec!["application/json;q=0.000, */*;q=1"],
            vec!["application/*;q=0, */*;q=1"],
            vec!["*/*;q=0"],
            vec!["application/json;q=1.5"],
            vec!["application/json;q=abc"],
            vec!["application/json; q=0; q=1"],
            vec!["application/json; p=\"unterminated; q=0"],
            vec!["application/json; ="],
            vec!["application/json; bad name=bad value"],
            vec!["application/json; p=\"foo\"bar"],
            vec!["application / json"],
            vec!["application / *"],
            vec!["* / *"],
            vec!["application/json; q = 0.5"],
            vec!["application/json; charset=latin1"],
            vec!["application/json; charset=utf-8; q=0, application/json; q=1"],
            vec!["application/json; q=0, application/json; version=2; q=1"],
        ] {
            assert!(
                !accepts_json_media_type(&rejected),
                "expected 406 rejection for Accept `{rejected:?}`"
            );
        }
    }

    #[test]
    fn base64_header_sentinel_decoder_handles_ascii_utf8_literals_and_errors() {
        assert_eq!(
            decode_base64_header_sentinel(b"  get_entity\t", 256).expect("plain ASCII"),
            Cow::Borrowed("get_entity")
        );
        assert_eq!(
            decode_base64_header_sentinel(b"=?base64?SGVsbG8sIOS4lueVjA==?=", 256)
                .expect("UTF-8 sentinel"),
            Cow::Owned::<str>("Hello, 世界".to_owned())
        );
        assert_eq!(
            decode_base64_header_sentinel(b"=?base64?IHBhZGRlZCA=?=", 256)
                .expect("padded whitespace sentinel"),
            Cow::Owned::<str>(" padded ".to_owned())
        );
        assert_eq!(
            decode_base64_header_sentinel(b"=?base64??=", 256).expect("empty sentinel"),
            Cow::Owned::<str>(String::new())
        );
        let literal_sentinel = "=?base64?Zm9v?=";
        let encoded_literal = format!(
            "=?base64?{}?=",
            crate::base64::encode_base64(literal_sentinel.as_bytes())
        );
        assert_eq!(
            decode_base64_header_sentinel(encoded_literal.as_bytes(), 256)
                .expect("double-encoded literal sentinel"),
            Cow::Owned::<str>(literal_sentinel.to_owned())
        );
        assert_eq!(
            decode_base64_header_sentinel(b"=?BASE64?Zm9v?=", 256)
                .expect("uppercase marker is literal, not decoded"),
            Cow::Borrowed("=?BASE64?Zm9v?=")
        );
        assert_eq!(
            decode_base64_header_sentinel(b"=?base64?Zm9v", 256),
            Err(HeaderSentinelError::MalformedSentinel)
        );
        assert_eq!(
            decode_base64_header_sentinel(b"=?base64?=", 256),
            Err(HeaderSentinelError::MalformedSentinel)
        );
        assert_eq!(
            decode_base64_header_sentinel(b"=?base64?Zh==?=", 256),
            Err(HeaderSentinelError::MalformedSentinel)
        );
        assert_eq!(
            decode_base64_header_sentinel(b"=?base64?/w==?=", 256),
            Err(HeaderSentinelError::MalformedSentinel)
        );
        assert_eq!(
            decode_base64_header_sentinel(b"bad\nvalue", 256),
            Err(HeaderSentinelError::InvalidCharacters)
        );
        assert_eq!(
            decode_base64_header_sentinel(b"0123456789", 9),
            Err(HeaderSentinelError::ValueTooLarge)
        );
    }

    #[test]
    fn if_none_match_handles_backslash_in_etag_and_rejects_list_wildcard() {
        assert!(
            !if_none_match_matches(Some("\"a\\\",\"b,*,c\""), "\"unrelated\""),
            "backslash inside RFC 9110 ETag must not escape closing quote or expose comma-wrapped *"
        );
        assert!(
            if_none_match_matches(Some("\"a\\\",\"abc\""), "\"abc\""),
            "backslash before closing quote must still split subsequent ETag list entries"
        );
        assert!(
            if_none_match_matches(Some("\"a\\\""), "\"a\\\""),
            "identical ETag ending in backslash must match"
        );
        assert!(
            !if_none_match_matches(Some("\"other\", *"), "\"abc\""),
            "wildcard '*' inside a comma-separated list violates RFC 9110 Section 13.1.2"
        );
        assert!(
            !if_none_match_matches(Some("*, \"other\""), "\"abc\""),
            "leading wildcard '*' inside a comma-separated list must be rejected"
        );
        assert!(
            if_none_match_matches(Some(" \t*\t "), "\"abc\""),
            "standalone OWS-trimmed wildcard '*' must match valid current ETag"
        );
        assert!(
            !if_none_match_matches(Some("*"), "unquoted"),
            "malformed unquoted current_etag must not match"
        );
        assert!(
            !if_none_match_matches(Some("unquoted"), "unquoted"),
            "malformed unquoted ETags must not match"
        );
        assert!(
            !if_none_match_matches(Some("\"a\"b\""), "\"a\"b\""),
            "opaque-tag with interior double quote must be rejected"
        );
        assert!(
            if_none_match_matches(Some("\"\""), "\"\""),
            "empty quoted opaque-tag is valid per RFC 9110 Section 8.8.3"
        );
    }

    #[test]
    fn accepts_json_media_type_ranks_parameterized_wildcards_above_bare_wildcards() {
        assert!(
            !accepts_json_media_type(&["application/*; charset=utf-8; q=0, application/*; q=1"]),
            "parameterized application/*; charset=utf-8; q=0 must override bare application/*; q=1"
        );
        assert!(
            !accepts_json_media_type(&["*/*; charset=utf-8; q=0, */*; q=1"]),
            "parameterized */*; charset=utf-8; q=0 must override bare */*; q=1"
        );
        assert!(
            accepts_json_media_type(&["application/*; q=0, application/*; charset=utf-8; q=1"]),
            "parameterized application/*; charset=utf-8; q=1 must override bare application/*; q=0"
        );
        assert!(
            accepts_json_media_type(&["*/*; q=0, */*; charset=utf-8; q=1"]),
            "parameterized */*; charset=utf-8; q=1 must override bare */*; q=0"
        );
        assert!(
            !accepts_json_media_type(&["*/*; charset=utf-8; q=1, application/*; q=0"]),
            "more specific application/* must still override parameterized */*"
        );
        assert!(
            !accepts_json_media_type(&["application/*; charset=utf-8; q=1, application/json; q=0"]),
            "exact application/json must still override parameterized application/*"
        );
    }

    #[test]
    fn parse_single_byte_range_handles_valid_rfc9110_offsets_above_u64_max() {
        assert_eq!(
            parse_single_byte_range("bytes=0-99999999999999999999", 1_000, 256),
            ByteRangeResult::Satisfied { start: 0, end: 255 }
        );
        assert_eq!(
            parse_single_byte_range("bytes=99999999999999999999-", 1_000, 256),
            ByteRangeResult::Unsatisfiable
        );
        assert_eq!(
            parse_single_byte_range("bytes=-99999999999999999999", 1_000, 256),
            ByteRangeResult::Satisfied { start: 0, end: 255 }
        );
        assert_eq!(
            parse_single_byte_range("bytes=-99999999999999999999", 0, 256),
            ByteRangeResult::Unsatisfiable
        );
        assert_eq!(
            parse_single_byte_range("bytes=99999999999999999999-10", 1_000, 256),
            ByteRangeResult::Ignore
        );
        assert_eq!(
            parse_single_byte_range(
                "bytes=99999999999999999999-99999999999999999998",
                1_000,
                256
            ),
            ByteRangeResult::Ignore
        );
        assert_eq!(
            parse_single_byte_range(
                "bytes=99999999999999999998-99999999999999999999",
                1_000,
                256
            ),
            ByteRangeResult::Unsatisfiable
        );
        assert_eq!(
            parse_single_byte_range(
                "bytes=99999999999999999999-99999999999999999999",
                1_000,
                256
            ),
            ByteRangeResult::Unsatisfiable
        );
        assert_eq!(
            parse_single_byte_range(
                "bytes=00000000000000000000000000-00000000000000000000000005",
                1_000,
                256
            ),
            ByteRangeResult::Satisfied { start: 0, end: 5 }
        );
        assert_eq!(
            parse_single_byte_range("bytes=-0000000000000000000000000", 1_000, 256),
            ByteRangeResult::Unsatisfiable
        );
        assert_eq!(
            parse_single_byte_range(
                "bytes=18446744073709551614-18446744073709551616",
                u64::MAX,
                256
            ),
            ByteRangeResult::Satisfied {
                start: u64::MAX - 1,
                end: u64::MAX - 1
            }
        );
    }

    #[test]
    fn accepts_json_media_type_rejects_invalid_rfc9110_field_bytes() {
        assert!(accepts_json_media_type(&[" \tapplication/json\t "]));
        for invalid_headers in [
            vec!["application/json, bad\r\n"],
            vec!["\r\n, application/json"],
            vec!["application/json", "text/plain\0"],
            vec!["application/json", "text/plain\x7f"],
            vec!["*/*; q=1, application/json; q=0\r\n"],
            vec!["application/json, text/plain-ü"],
            vec!["application/json; charset=\"utf-8\"\x0b"],
            vec!["application/json\n"],
        ] {
            assert!(
                !accepts_json_media_type(&invalid_headers),
                "expected rejection for Accept header containing forbidden RFC 9110 bytes: {invalid_headers:?}"
            );
        }
    }

    #[test]
    fn executable_javascript_mime_detection_and_safe_downgrade_cover_variants_and_params() {
        for js_mime in [
            "text/javascript",
            "TEXT/JAVASCRIPT",
            " \ttext/javascript ; charset=utf-8 ",
            "application/javascript",
            "Application/JavaScript; charset=UTF-8",
            "application/x-javascript",
            "APPLICATION/X-JAVASCRIPT; version=1.5",
            "text/ecmascript",
            "  Text/ECMAScript ; foo=bar",
            "application/ecmascript",
            "application/ecmascript;charset=utf-8",
        ] {
            assert!(
                is_executable_javascript_mime(js_mime),
                "expected executable JS MIME match for `{js_mime}`"
            );
            assert_eq!(
                safe_untrusted_file_mime(js_mime),
                "text/plain; charset=utf-8",
                "expected safe downgrade for `{js_mime}`"
            );
        }

        for non_js_mime in [
            "",
            "   ",
            "; text/javascript",
            "text/plain",
            "text/plain; charset=utf-8",
            "application/json",
            "application/octet-stream",
            "application/javascript+xml",
            "text/javascript-extra",
            "image/png",
            "application/pdf",
        ] {
            assert!(
                !is_executable_javascript_mime(non_js_mime),
                "expected non-JS MIME for `{non_js_mime}`"
            );
            assert_eq!(
                safe_untrusted_file_mime(non_js_mime),
                non_js_mime,
                "expected pass-through for `{non_js_mime}`"
            );
        }
    }

    #[test]
    fn format_http_imf_fixdate_formats_epoch_known_dates_and_clamps_extremes() {
        assert_eq!(
            format_http_imf_fixdate(0),
            "Thu, 01 Jan 1970 00:00:00 GMT",
            "Unix epoch must format as RFC 9110 IMF-fixdate"
        );
        assert_eq!(
            format_http_imf_fixdate(1_700_000_000),
            "Tue, 14 Nov 2023 22:13:20 GMT"
        );
        let oct_2026 =
            crate::time::days_from_civil(2026, 10, 21) * SECONDS_PER_DAY + 7 * 3_600 + 28 * 60;
        assert_eq!(
            format_http_imf_fixdate(oct_2026),
            "Wed, 21 Oct 2026 07:28:00 GMT"
        );
        let leap_day =
            crate::time::days_from_civil(2024, 2, 29) * SECONDS_PER_DAY + 23 * 3_600 + 59 * 60 + 59;
        assert_eq!(
            format_http_imf_fixdate(leap_day),
            "Thu, 29 Feb 2024 23:59:59 GMT"
        );

        // Negative values clamp to Unix epoch without panicking or emitting pre-1970 dates.
        for negative in [-1, -SECONDS_PER_DAY, i64::MIN] {
            assert_eq!(
                format_http_imf_fixdate(negative),
                "Thu, 01 Jan 1970 00:00:00 GMT",
                "negative unix_secs `{negative}` must clamp to Unix epoch"
            );
        }

        // Exact 9999-12-31 23:59:59 GMT boundary and overflow clamping.
        assert_eq!(
            format_http_imf_fixdate(MAX_IMF_FIXDATE_UNIX_SECS),
            "Fri, 31 Dec 9999 23:59:59 GMT"
        );
        for overflow in [MAX_IMF_FIXDATE_UNIX_SECS + 1, i64::MAX] {
            assert_eq!(
                format_http_imf_fixdate(overflow),
                "Fri, 31 Dec 9999 23:59:59 GMT",
                "overflow unix_secs `{overflow}` must clamp to 9999-12-31 23:59:59 GMT"
            );
        }
    }

    #[test]
    fn format_weak_mtime_etag_encodes_lowercase_hex_and_validates_with_rfc9110_helpers() {
        assert_eq!(format_weak_mtime_etag(0, 0), "W/\"0-0\"");
        let sample = format_weak_mtime_etag(0x1a2b_3c4d, 0x00ff);
        assert_eq!(sample, "W/\"1a2b3c4d-ff\"");
        assert!(if_none_match_matches(Some(&sample), &sample));
        assert!(!is_valid_strong_etag(&sample));
        assert_eq!(
            format_weak_mtime_etag(u128::from(u64::MAX), u64::MAX),
            "W/\"ffffffffffffffff-ffffffffffffffff\""
        );
    }

    #[test]
    fn is_active_document_mime_classifies_html_svg_xhtml_xml_and_excludes_safe_or_script_types() {
        for active_mime in [
            "text/html",
            "text/html; charset=utf-8",
            "TEXT/HTML; charset=UTF-8",
            " \ttext/html ; charset=utf-8 ",
            "image/svg+xml",
            "IMAGE/SVG+XML; charset=utf-8",
            "application/xhtml+xml",
            "Application/XHTML+XML; charset=utf-8",
            "text/xml",
            "text/xml; charset=utf-8",
            "application/xml",
            "application/xml; charset=utf-8",
            "application/rdf+xml",
            "application/atom+xml; charset=utf-8",
            "application/vnd.example+html",
            "text/vnd.doc+HTML; version=1",
        ] {
            assert!(
                is_active_document_mime(active_mime),
                "expected active document MIME match for `{active_mime}`"
            );
        }

        for non_active_mime in [
            "",
            "   ",
            "; text/html",
            "text/+xml",
            "text/+html",
            "+xml",
            "/+xml",
            "text/html/extra",
            "text/html5",
            "text/xml-ish",
            "application/pdf",
            "application/json",
            "application/octet-stream",
            "text/plain; charset=utf-8",
            "text/css; charset=utf-8",
            "text/javascript; charset=utf-8",
            "application/javascript",
            "image/png",
            "video/mp4",
        ] {
            assert!(
                !is_active_document_mime(non_active_mime),
                "expected non-active MIME for `{non_active_mime}`"
            );
        }
    }
}
