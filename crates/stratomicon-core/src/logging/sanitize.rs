// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Single-pass `O(N)` secret sanitizer, control-character scanner, diagnostic line formatter,
//! `@meta` header serializer, and structured line parser (zero disk I/O).

use std::borrow::Cow;
use std::cmp::Reverse;
use std::collections::BTreeMap;

use stratomicon_library::{is_forbidden_control_or_bidi, sanitize_slug_token, truncate_utf8};

use super::types::{
    is_header_line, LogLevel, LogLineEntry, LogMetadata, LogSource, LOG_FILE_PREFIX,
    LOG_FILE_SUFFIX, LOG_HEADER_END_BANNER, LOG_HEADER_START_BANNER, MAX_LOG_EVENT_BYTES,
    MAX_LOG_FIELD_COUNT, MAX_LOG_FIELD_VALUE_BYTES, MAX_LOG_MESSAGE_BYTES,
};

/// Initial pre-allocated byte capacity for a formatted single-line diagnostic entry.
const INITIAL_LOG_LINE_CAPACITY: usize = 128;

/// Maximum permitted byte length of a sanitized structured field key.
const MAX_LOG_FIELD_KEY_BYTES: usize = 64;

/// Minimum extra lookahead bytes sanitized past `max_bytes` so boundary-straddling secrets redact cleanly.
const MAX_LOG_PRE_SANITIZE_SLACK_BYTES: usize = 4_096;

/// Multiplier bounding raw bytes scanned before pre-collapsing ANSI/control padding.
const MAX_LOG_RAW_SCAN_MULTIPLIER: usize = 4;

/// Maximum per-secret lookahead extension added to the pre-sanitize window.
const MAX_LOG_SECRET_LOOKAHEAD_BYTES: usize = 8_192;

/// Minimum unterminated URL authority length on a pre-truncated buffer treated as an oversized credential.
const MAX_TRUNCATED_AUTHORITY_BYTES: usize = 1_024;

/// Maximum ASCII byte length scanned for an RFC 3986 URI scheme prefix.
const MAX_URI_SCHEME_BYTES: usize = 32;

/// Minimum credential token byte length required before redacting free-text auth schemes.
const MIN_AUTH_TOKEN_BYTES: usize = 6;

/// Redaction placeholder replacing sensitive credential and token substrings.
const REDACTED_MARKER: &str = "[REDACTED]";

/// Lowercase identifier prefixes that represent safe boolean predicates rather than secret values.
const SAFE_SECRET_KEY_PREFIXES: &[&str] = &["allow", "has", "is", "require", "supports", "use"];

/// Lowercase identifier suffixes that represent safe metadata rather than secret values.
const SAFE_SECRET_KEY_SUFFIXES: &[&str] = &[
    "bytes",
    "cleared",
    "code",
    "configured",
    "count",
    "enabled",
    "expired",
    "hash",
    "kind",
    "len",
    "length",
    "mode",
    "present",
    "required",
    "sha256",
    "status",
    "valid",
];

/// Lowercase field keys whose values are unconditionally redacted.
const SECRET_FIELD_KEYS: &[&str] = &[
    "api_key",
    "apikey",
    "authorization",
    "cookie",
    "credential",
    "credentials",
    "passwd",
    "password",
    "private_key",
    "secret",
    "token",
];

/// Lowercase two-segment secret key suffixes (for example `x_api_key`, `signing_key`).
const SECRET_KEY_SUFFIX_PAIRS: &[(&str, &str)] = &[
    ("access", "key"),
    ("api", "key"),
    ("auth", "header"),
    ("auth", "key"),
    ("basic", "auth"),
    ("bearer", "auth"),
    ("private", "key"),
    ("secret", "key"),
    ("signing", "key"),
];

/// Lowercase single-segment secret identifiers matched at the start or end of composite keys.
const SECRET_KEY_SEGMENTS: &[&str] = &[
    "apikey",
    "authorization",
    "cookie",
    "credential",
    "credentials",
    "passwd",
    "password",
    "secret",
    "token",
];

/// Borrowed parameters describing one diagnostic event formatted by [`build_formatted_log_entry`].
pub(super) struct LogEntryFormatInput<'a> {
    pub(super) event: &'a str,
    pub(super) fields: &'a BTreeMap<String, String>,
    pub(super) level: LogLevel,
    pub(super) message: Option<&'a str>,
    pub(super) secrets: &'a [String],
    pub(super) seq: u64,
    pub(super) source: &'a LogSource,
    pub(super) timestamp_iso: &'a str,
}

/// Output of [`collapse_control_chars_bounded`], preserving truncation status and remapped
/// Pass-1 protected marker ranges.
struct CollapsedControlOutput {
    hit_limit: bool,
    protected_ranges: Vec<(usize, usize)>,
    text: String,
}

/// Single-pass scanner state for stripping ANSI and 8-bit CSI escape sequences.
#[derive(Clone, Copy, Eq, PartialEq)]
enum ControlScanState {
    AfterEscape,
    InCsi,
    Normal,
}

/// Output of [`redact_registered_secrets`], preserving emitted marker spans and the remapped
/// lookahead emission limit.
struct SecretRedactionOutcome<'a> {
    mapped_limit: Option<usize>,
    protected_ranges: Vec<(usize, usize)>,
    text: Cow<'a, str>,
}

/// Formats and builds a pre-parsed [`LogLineEntry`] directly without a second parse pass.
#[must_use]
pub(super) fn build_formatted_log_entry(input: &LogEntryFormatInput<'_>) -> LogLineEntry {
    let LogEntryFormatInput {
        event,
        fields,
        level,
        message,
        secrets,
        seq,
        source,
        timestamp_iso,
    } = *input;
    let safe_event = sanitize_event_token(event, secrets);
    let mut line = String::with_capacity(INITIAL_LOG_LINE_CAPACITY);
    line.push_str(timestamp_iso);
    line.push_str(" [");
    line.push_str(level.padded_label());
    line.push_str("] [");
    line.push_str(&source.padded_label());
    line.push_str("] ");
    line.push_str(&safe_event);

    let mut has_payload = false;
    let mut sanitized_message = None;
    if let Some(raw_message) = message {
        let trimmed_message = raw_message.trim();
        if !trimmed_message.is_empty() {
            let cleaned_message =
                sanitize_bounded_log_value(trimmed_message, MAX_LOG_MESSAGE_BYTES, secrets);
            let formatted = quote_cleaned_value(&cleaned_message, true);
            line.push_str(" | message=");
            line.push_str(&formatted);
            sanitized_message = Some(cleaned_message);
            has_payload = true;
        }
    }

    let mut sanitized_fields = BTreeMap::new();
    for (key, value) in fields.iter().take(MAX_LOG_FIELD_COUNT) {
        let safe_key = sanitize_field_key(key);
        if safe_key.is_empty() {
            continue;
        }
        if sanitized_message.is_none() && safe_key == "message" {
            let cleaned_message = sanitize_bounded_log_value(value, MAX_LOG_MESSAGE_BYTES, secrets);
            line.push_str(if has_payload { " " } else { " | " });
            has_payload = true;
            line.push_str("message=");
            line.push_str(&quote_cleaned_value(&cleaned_message, true));
            sanitized_message = Some(cleaned_message);
            continue;
        }
        line.push_str(if has_payload { " " } else { " | " });
        has_payload = true;
        line.push_str(&safe_key);
        line.push('=');
        if is_secret_field_key(&safe_key) {
            line.push_str(REDACTED_MARKER);
            sanitized_fields.insert(safe_key, REDACTED_MARKER.to_owned());
        } else {
            let cleaned_value =
                sanitize_bounded_log_value(value, MAX_LOG_FIELD_VALUE_BYTES, secrets);
            line.push_str(&quote_cleaned_value(&cleaned_value, false));
            sanitized_fields.insert(safe_key, cleaned_value);
        }
    }

    LogLineEntry {
        event: Some(safe_event),
        fields: sanitized_fields,
        is_header: false,
        level: Some(level),
        message: sanitized_message,
        seq,
        source_label: Some(source.canonical_label()),
        text: line,
        timestamp_utc: Some(timestamp_iso.to_owned()),
    }
}

/// Builds the canonical dated log filename `stratomicon_<YYYY-MM-DD>_<platform>_<vault>.log`.
#[must_use]
pub(super) fn format_log_file_name(utc_date: &str, platform: &str, vault_id: &str) -> String {
    let safe_platform = sanitize_slug_token(platform, "unknown", 24);
    let safe_vault = sanitize_slug_token(vault_id, "app", 48);
    format!("{LOG_FILE_PREFIX}{utc_date}_{safe_platform}_{safe_vault}{LOG_FILE_SUFFIX}")
}

/// Formats the `@meta` header lines written at the top of every diagnostic log file.
#[must_use]
pub(super) fn format_meta_header_lines(metadata: &LogMetadata, file_name: &str) -> Vec<String> {
    let safe_version = format_field_value(&metadata.app_version, &[], false);
    let safe_platform = format_field_value(&metadata.platform, &[], false);
    let safe_mode = format_field_value(&metadata.runtime_mode, &[], false);
    let safe_session = format_field_value(&metadata.session_id, &[], false);
    let safe_vault = format_field_value(&metadata.vault_id, &[], false);
    let safe_file = format_field_value(file_name, &[], false);
    let safe_start = format_field_value(&metadata.session_start_utc, &[], false);

    vec![
        LOG_HEADER_START_BANNER.to_owned(),
        format!(
            "@meta format=1 file={safe_file} app_version={safe_version} platform={safe_platform} mode={safe_mode}"
        ),
        format!(
            "@meta session={safe_session} vault={safe_vault} min_level={} include_plugins={} session_start={safe_start}",
            metadata.minimum_level.label(),
            metadata.include_plugins
        ),
        LOG_HEADER_END_BANNER.to_owned(),
    ]
}

/// Parses a single formatted diagnostic line into a pre-classified structured [`LogLineEntry`].
#[must_use]
pub(super) fn parse_log_line_entry(line: &str, seq: u64) -> LogLineEntry {
    if is_header_line(line) {
        return LogLineEntry {
            event: None,
            fields: BTreeMap::new(),
            is_header: true,
            level: None,
            message: None,
            seq,
            source_label: None,
            text: line.to_owned(),
            timestamp_utc: None,
        };
    }

    let (timestamp_utc, level, after_level) = match extract_bracket_token_with_prefix(line) {
        Some((prefix, token, rest)) => {
            let trimmed_prefix = prefix.trim();
            let timestamp = (!trimmed_prefix.is_empty()).then(|| trimmed_prefix.to_owned());
            (timestamp, LogLevel::from_str_name(token), rest)
        }
        None => (None, None, line),
    };
    let (source_label, after_source) = match extract_bracket_token(after_level) {
        Some((token, rest)) => {
            let trimmed = token.trim();
            let source = (!trimmed.is_empty()).then(|| trimmed.to_owned());
            (source, rest)
        }
        None => (None, after_level),
    };

    let (event, message, fields) = parse_event_and_payload(after_source);

    LogLineEntry {
        event,
        fields,
        is_header: false,
        level,
        message,
        seq,
        source_label,
        text: line.to_owned(),
        timestamp_utc,
    }
}

/// Sanitizes a structured field key into safe ASCII identifier characters up to
/// [`MAX_LOG_FIELD_KEY_BYTES`], filtering non-identifier bytes before enforcing length caps.
#[must_use]
pub(crate) fn sanitize_field_key(raw_key: &str) -> String {
    let mut key = String::with_capacity(raw_key.len().min(MAX_LOG_FIELD_KEY_BYTES));
    for byte in raw_key.trim().bytes() {
        if key.len() >= MAX_LOG_FIELD_KEY_BYTES {
            break;
        }
        if byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-' | b'.') {
            key.push(char::from(byte));
        }
    }
    key
}

/// Redacts registered secrets, control/ANSI/`BiDi` characters, credentials, tokens, and URL
/// userinfo in a single `O(N)` pass.
#[must_use]
pub(crate) fn sanitize_log_text(input: &str, secrets: &[String]) -> String {
    sanitize_log_text_with_truncation_flag(input, secrets, false)
}

/// Advances past an HTTP `Bearer`/`Basic` credential token starting at `start`, treating
/// Pass-1 [`REDACTED_MARKER`] placeholders as atomic token units.
fn advance_auth_token(bytes: &[u8], start: usize) -> usize {
    let marker = REDACTED_MARKER.as_bytes();
    let mut index = start;
    while index < bytes.len() {
        if bytes[index..].starts_with(marker) {
            index += marker.len();
        } else if is_token_byte(bytes[index]) {
            index += 1;
        } else {
            break;
        }
    }
    index
}

/// Advances past an unquoted secret or `Authorization` header value starting at `start`,
/// treating Pass-1 [`REDACTED_MARKER`] placeholders as atomic non-delimiter units.
fn advance_unquoted_secret_value(bytes: &[u8], start: usize) -> usize {
    let marker = REDACTED_MARKER.as_bytes();
    let mut index = start;
    while index < bytes.len() {
        if bytes[index..].starts_with(marker) {
            index += marker.len();
        } else if !is_secret_value_delimiter(bytes[index]) {
            index += 1;
        } else {
            break;
        }
    }
    index
}

/// Collapses control, ANSI CSI, C1, and `BiDi` characters while bounding output to `max_bytes`
/// and remapping Pass-1 `protected` marker spans into output byte coordinates.
fn collapse_control_chars_bounded(
    input: &str,
    max_bytes: usize,
    protected: &[(usize, usize)],
) -> CollapsedControlOutput {
    let mut output = String::with_capacity(input.len().min(max_bytes));
    let mut output_protected = Vec::with_capacity(protected.len());
    let mut previous_was_space = false;
    let mut protected_index = 0usize;
    let mut state = ControlScanState::Normal;

    for (byte_index, character) in input.char_indices() {
        while protected_index < protected.len() && protected[protected_index].1 <= byte_index {
            protected_index += 1;
        }
        let in_protected =
            protected_index < protected.len() && byte_index >= protected[protected_index].0;
        if in_protected {
            state = ControlScanState::Normal;
        }
        let length_before = output.len();
        state = process_control_char(character, state, &mut previous_was_space, &mut output);
        if output.len() > max_bytes {
            output.truncate(length_before);
            return CollapsedControlOutput {
                hit_limit: true,
                protected_ranges: output_protected,
                text: output,
            };
        }
        if in_protected && output.len() > length_before {
            if let Some(last_range) = output_protected.last_mut() {
                if last_range.1 == length_before {
                    last_range.1 = output.len();
                    continue;
                }
            }
            output_protected.push((length_before, output.len()));
        }
    }
    CollapsedControlOutput {
        hit_limit: false,
        protected_ranges: output_protected,
        text: output,
    }
}

/// Returns true when `text` contains any ANSI escape, CSI, C0/C1 control, or `BiDi` character.
fn contains_control_or_escape(text: &str) -> bool {
    text.chars().any(|character| {
        character == '\x1b' || character == '\u{009B}' || is_forbidden_control_or_bidi(character)
    })
}

/// Detects an odd-length backslash-escaped quote prefix (`\"`, `\'`, `\\\"`, ...) at `index`.
fn detect_escaped_quote(bytes: &[u8], index: usize) -> Option<(usize, u8)> {
    let mut slash_count = 0usize;
    while bytes.get(index.saturating_add(slash_count)) == Some(&b'\\') {
        slash_count += 1;
    }
    if slash_count == 0 || slash_count % 2 == 0 {
        return None;
    }
    let &quote_byte = bytes
        .get(index.saturating_add(slash_count))
        .filter(|byte| matches!(byte, b'"' | b'\''))?;
    Some((slash_count, quote_byte))
}

/// Extracts the first `[TOKEN]` bracketed slice and returns `(inner_token, remainder)`.
fn extract_bracket_token(input: &str) -> Option<(&str, &str)> {
    let (_, token, remainder) = extract_bracket_token_with_prefix(input)?;
    Some((token, remainder))
}

/// Extracts `(prefix_before_bracket, inner_token, remainder_after_bracket)` for the first `[TOKEN]`.
fn extract_bracket_token_with_prefix(input: &str) -> Option<(&str, &str, &str)> {
    let open = input.find('[')?;
    let prefix = &input[..open];
    let after_open = &input[open + 1..];
    let close = after_open.find(']')?;
    let token = &after_open[..close];
    let remainder = &after_open[close + 1..];
    Some((prefix, token, remainder))
}

/// Finds the earliest occurrence of `secret` in `input` at or after `start` that does not overlap
/// any sorted, non-overlapping byte span in `protected`.
fn find_next_unprotected_secret(
    input: &str,
    secret: &str,
    start: usize,
    protected: &[(usize, usize)],
) -> Option<usize> {
    let mut search_from = start;
    while search_from <= input.len() {
        let offset = input.get(search_from..)?.find(secret)?;
        let match_start = search_from + offset;
        let match_end = match_start + secret.len();
        if protected.is_empty() {
            return Some(match_start);
        }
        let range_index = protected.partition_point(|&(_, range_end)| range_end <= match_start);
        if let Some(&(range_start, range_end)) = protected.get(range_index) {
            if range_start < match_end {
                search_from = range_end;
                continue;
            }
        }
        return Some(match_start);
    }
    None
}

/// Formats and optionally quotes a sanitized structured field value.
fn format_field_value(raw: &str, secrets: &[String], always_quote: bool) -> String {
    let cleaned = sanitize_log_text(raw, secrets);
    quote_cleaned_value(&cleaned, always_quote)
}

/// Returns true when `bytes[..scheme_end]` ends with RFC 3986 scheme bytes containing an ASCII letter.
fn has_preceding_rfc3986_scheme(bytes: &[u8], scheme_end: usize) -> bool {
    if scheme_end == 0 || !is_rfc3986_scheme_char(bytes[scheme_end - 1]) {
        return false;
    }
    let scan_start = scheme_end.saturating_sub(MAX_URI_SCHEME_BYTES);
    let mut index = scheme_end;
    let mut has_ascii_alpha = false;
    while index > scan_start {
        index -= 1;
        let byte = bytes[index];
        if !is_rfc3986_scheme_char(byte) {
            break;
        }
        if byte.is_ascii_alphabetic() {
            has_ascii_alpha = true;
        }
    }
    has_ascii_alpha
}

/// Returns true when `byte` is permitted inside an RFC 3986 URI scheme after the initial letter.
const fn is_rfc3986_scheme_char(byte: u8) -> bool {
    byte.is_ascii_alphanumeric() || matches!(byte, b'+' | b'-' | b'.')
}

/// Returns true when `key` identifies an exact or composite sensitive secret field name
/// (such as `password`, `access_token`, `webdav_password`, `client_secret`, `x_api_key`,
/// or `signing_key`) while preserving safe boolean/counter keys (`has_credentials`, `token_count`).
fn is_secret_field_key(key: &str) -> bool {
    if SECRET_FIELD_KEYS
        .iter()
        .any(|secret_key| key.eq_ignore_ascii_case(secret_key))
    {
        return true;
    }

    let mut first_segment: Option<&str> = None;
    let mut prev_segment: Option<&str> = None;
    let mut last_segment: Option<&str> = None;
    let mut segment_count = 0usize;

    for segment in key.split(|character: char| !character.is_ascii_alphanumeric()) {
        if segment.is_empty() {
            continue;
        }
        if first_segment.is_none() {
            first_segment = Some(segment);
        }
        prev_segment = last_segment;
        last_segment = Some(segment);
        segment_count += 1;
    }

    let (Some(first), Some(last)) = (first_segment, last_segment) else {
        return false;
    };
    if segment_count < 2 {
        return false;
    }
    if SAFE_SECRET_KEY_PREFIXES
        .iter()
        .any(|prefix| first.eq_ignore_ascii_case(prefix))
    {
        return false;
    }
    if SAFE_SECRET_KEY_SUFFIXES
        .iter()
        .any(|suffix| last.eq_ignore_ascii_case(suffix))
    {
        return false;
    }
    if SECRET_KEY_SEGMENTS
        .iter()
        .any(|segment| last.eq_ignore_ascii_case(segment) || first.eq_ignore_ascii_case(segment))
    {
        return true;
    }
    if let Some(previous) = prev_segment {
        return SECRET_KEY_SUFFIX_PAIRS.iter().any(|(left, right)| {
            previous.eq_ignore_ascii_case(left) && last.eq_ignore_ascii_case(right)
        });
    }
    false
}

/// Returns true when `byte` terminates an unquoted bearer/basic token or secret value inside free text.
const fn is_secret_value_delimiter(byte: u8) -> bool {
    byte.is_ascii_whitespace() || matches!(byte, b',' | b';' | b'"' | b'\'' | b'&' | b')' | b']')
}

/// Returns true when `byte` is a token character permitted inside an HTTP Basic or Bearer credential.
const fn is_token_byte(byte: u8) -> bool {
    byte.is_ascii_alphanumeric() || matches!(byte, b'+' | b'/' | b'=' | b'.' | b'_' | b'~' | b'-')
}

/// Returns true when `index` starts an ASCII word boundary in `bytes`.
fn is_word_boundary(bytes: &[u8], index: usize) -> bool {
    index == 0 || !(bytes[index - 1].is_ascii_alphanumeric() || bytes[index - 1] == b'_')
}

/// Attempts to match and redact `Bearer/Basic <token>` at `cursor`.
fn match_auth_scheme(input: &str, cursor: usize, output: &mut String) -> Option<usize> {
    let bytes = input.as_bytes();
    if !is_word_boundary(bytes, cursor) {
        return None;
    }
    let tail_bytes = bytes.get(cursor..)?;
    let scheme_length = match_bearer_or_basic_prefix(tail_bytes)?;
    if !bytes
        .get(cursor + scheme_length)
        .is_some_and(u8::is_ascii_whitespace)
    {
        return None;
    }

    let mut token_start = cursor + scheme_length;
    while token_start < bytes.len() && bytes[token_start].is_ascii_whitespace() {
        token_start += 1;
    }
    if let Some(&quote_byte) = bytes
        .get(token_start)
        .filter(|byte| matches!(byte, b'"' | b'\''))
    {
        return match_quoted_auth_token(input, cursor, token_start, quote_byte, output);
    }
    if let Some((slash_count, quote_byte)) = detect_escaped_quote(bytes, token_start) {
        return match_escaped_quoted_auth_token(
            input,
            cursor,
            token_start,
            slash_count,
            quote_byte,
            output,
        );
    }
    let token_end = advance_auth_token(bytes, token_start);
    if token_end.saturating_sub(token_start) < MIN_AUTH_TOKEN_BYTES {
        return None;
    }

    output.push_str(&input[cursor..token_start]);
    output.push_str(REDACTED_MARKER);
    Some(token_end)
}

/// Redacts `Authorization: Bearer <token>` or `Authorization: Basic <token>` preserving the scheme.
fn match_authorization_header_value(
    input: &str,
    header_start: usize,
    value_start: usize,
    output: &mut String,
) -> Option<usize> {
    let bytes = input.as_bytes();
    let tail_bytes = bytes.get(value_start..)?;
    let scheme_length = match_bearer_or_basic_prefix(tail_bytes)?;
    if !bytes
        .get(value_start + scheme_length)
        .is_some_and(u8::is_ascii_whitespace)
    {
        return None;
    }

    let mut token_start = value_start + scheme_length;
    while token_start < bytes.len() && bytes[token_start].is_ascii_whitespace() {
        token_start += 1;
    }
    if let Some(&quote_byte) = bytes
        .get(token_start)
        .filter(|byte| matches!(byte, b'"' | b'\''))
    {
        return match_quoted_secret_value(input, header_start, token_start, quote_byte, output);
    }
    if let Some((slash_count, quote_byte)) = detect_escaped_quote(bytes, token_start) {
        return match_escaped_quoted_secret_value(
            input,
            header_start,
            token_start,
            slash_count,
            quote_byte,
            output,
        );
    }
    let token_end = advance_unquoted_secret_value(bytes, token_start);
    if token_end == token_start {
        return None;
    }

    output.push_str(&input[header_start..token_start]);
    output.push_str(REDACTED_MARKER);
    Some(token_end)
}

/// Matches a case-insensitive `bearer` (`6`) or `basic` (`5`) ASCII prefix.
fn match_bearer_or_basic_prefix(tail_bytes: &[u8]) -> Option<usize> {
    if tail_bytes.len() >= 7
        && tail_bytes
            .get(..6)
            .is_some_and(|slice| slice.eq_ignore_ascii_case(b"bearer"))
    {
        Some(6)
    } else if tail_bytes.len() >= 6
        && tail_bytes
            .get(..5)
            .is_some_and(|slice| slice.eq_ignore_ascii_case(b"basic"))
    {
        Some(5)
    } else {
        None
    }
}

/// Redacts a backslash-escaped quoted `Bearer`/`Basic` token (`\"...\"`, `\'...\'`, `\\\"...\\\"`)
/// when closed by matching escaped quotes, an outer closing quote, or truncated at end-of-input.
fn match_escaped_quoted_auth_token(
    input: &str,
    cursor: usize,
    escape_start: usize,
    slash_count: usize,
    quote_byte: u8,
    output: &mut String,
) -> Option<usize> {
    let bytes = input.as_bytes();
    let inner_start = escape_start.saturating_add(slash_count).saturating_add(1);
    let inner_end = advance_auth_token(bytes, inner_start);
    if inner_end.saturating_sub(inner_start) < MIN_AUTH_TOKEN_BYTES {
        return None;
    }
    let closing_quote_index = inner_end.saturating_add(slash_count);
    let has_matching_closing = bytes
        .get(inner_end..closing_quote_index)
        .is_some_and(|slice| slice.iter().all(|byte| *byte == b'\\'))
        && bytes.get(closing_quote_index) == Some(&quote_byte);
    if has_matching_closing {
        let after_closing = closing_quote_index.saturating_add(1);
        output.push_str(&input[cursor..inner_start]);
        output.push_str(REDACTED_MARKER);
        output.push_str(&input[inner_end..after_closing]);
        return Some(after_closing);
    }
    let truncated_at_boundary = bytes.get(inner_end) == Some(&quote_byte)
        || bytes
            .get(inner_end..)
            .is_some_and(|tail| tail.iter().all(|byte| *byte == b'\\'));
    if truncated_at_boundary {
        output.push_str(&input[cursor..inner_start]);
        output.push_str(REDACTED_MARKER);
        return Some(inner_end);
    }
    None
}

/// Redacts a backslash-escaped quoted secret value (`\"...\"`, `\'...\'`, `\\\"...\\\"`)
/// starting at `escape_start` while preserving outer delimiters.
fn match_escaped_quoted_secret_value(
    input: &str,
    cursor: usize,
    escape_start: usize,
    slash_count: usize,
    quote_byte: u8,
    output: &mut String,
) -> Option<usize> {
    let bytes = input.as_bytes();
    let value_start = escape_start + slash_count + 1;
    let mut scan_index = value_start;
    let mut closing_end: Option<usize> = None;

    while scan_index < bytes.len() {
        let byte = bytes[scan_index];
        if byte == quote_byte {
            break;
        }
        if byte == b'\\' {
            let mut run = 0usize;
            while bytes.get(scan_index.saturating_add(run)) == Some(&b'\\') {
                run += 1;
            }
            let after_run = scan_index + run;
            if bytes.get(after_run) == Some(&quote_byte) {
                if run == slash_count {
                    closing_end = Some(after_run + 1);
                    break;
                }
                if run > slash_count && run % 2 == 1 {
                    scan_index = after_run + 1;
                    continue;
                }
                scan_index = if run % 2 == 0 { after_run } else { scan_index };
                break;
            }
            if run % 2 == 1 && after_run < bytes.len() {
                let char_length = input
                    .get(after_run..)
                    .and_then(|tail| tail.chars().next())
                    .map_or(1, char::len_utf8);
                scan_index = after_run + char_length;
            } else {
                scan_index = after_run;
            }
            continue;
        }
        scan_index += 1;
    }

    if scan_index == value_start {
        return None;
    }
    output.push_str(&input[cursor..value_start]);
    output.push_str(REDACTED_MARKER);
    if let Some(after_closing) = closing_end {
        output.push_str(&input[scan_index..after_closing]);
        Some(after_closing)
    } else {
        Some(scan_index)
    }
}

/// Redacts a single- or double-quoted `Bearer`/`Basic` token when closed or truncated at end-of-input.
fn match_quoted_auth_token(
    input: &str,
    cursor: usize,
    quote_start: usize,
    quote_byte: u8,
    output: &mut String,
) -> Option<usize> {
    let bytes = input.as_bytes();
    let inner_start = quote_start + 1;
    let inner_end = advance_auth_token(bytes, inner_start);
    if inner_end.saturating_sub(inner_start) < MIN_AUTH_TOKEN_BYTES {
        return None;
    }
    if bytes.get(inner_end) == Some(&quote_byte) {
        output.push_str(&input[cursor..inner_start]);
        output.push_str(REDACTED_MARKER);
        output.push(char::from(quote_byte));
        return Some(inner_end + 1);
    }
    if inner_end == bytes.len() {
        output.push_str(&input[cursor..inner_start]);
        output.push_str(REDACTED_MARKER);
        return Some(inner_end);
    }
    None
}

/// Redacts a single- or double-quoted secret value starting at `quote_index` while preserving quotes.
fn match_quoted_secret_value(
    input: &str,
    cursor: usize,
    quote_index: usize,
    quote_byte: u8,
    output: &mut String,
) -> Option<usize> {
    let bytes = input.as_bytes();
    let value_start = quote_index + 1;
    let mut scan_index = value_start;
    let mut escaped = false;

    while scan_index < bytes.len() {
        let byte = bytes[scan_index];
        if escaped {
            escaped = false;
            scan_index += 1;
            continue;
        }
        if byte == b'\\' {
            escaped = true;
            scan_index += 1;
            continue;
        }
        if byte == quote_byte {
            break;
        }
        scan_index += 1;
    }

    if scan_index == value_start {
        return None;
    }
    output.push_str(&input[cursor..value_start]);
    output.push_str(REDACTED_MARKER);
    if bytes.get(scan_index) == Some(&quote_byte) {
        output.push(char::from(quote_byte));
        Some(scan_index + 1)
    } else {
        Some(scan_index)
    }
}

/// Attempts to match and redact `password=...`, `access_token=...`, `webdav_password="..."`,
/// `token: '...'`, JSON `"client_secret": "val"`, `cookie=...`, `private_key=...`, and
/// `authorization:...` at `cursor`.
fn match_secret_kv(input: &str, cursor: usize, output: &mut String) -> Option<usize> {
    let bytes = input.as_bytes();
    if !is_word_boundary(bytes, cursor) {
        return None;
    }
    let first_byte = *bytes.get(cursor)?;
    if !first_byte.is_ascii_alphabetic() {
        return None;
    }

    let key_limit = cursor
        .saturating_add(MAX_LOG_FIELD_KEY_BYTES)
        .min(bytes.len());
    let mut key_end = cursor;
    while key_end < key_limit {
        let byte = bytes[key_end];
        if byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-') {
            key_end += 1;
        } else {
            break;
        }
    }
    while key_end > cursor && bytes[key_end - 1] == b'-' {
        key_end -= 1;
    }
    let matched_key = input.get(cursor..key_end)?;
    if matched_key.len() < 5 || !is_secret_field_key(matched_key) {
        return None;
    }

    let mut scan_index = key_end;
    // Consume matching closing quote on JSON/quoted or backslash-escaped keys (`"password":`, `\"password\":`).
    if cursor > 0 && matches!(bytes[cursor - 1], b'"' | b'\'') {
        let quote_byte = bytes[cursor - 1];
        if bytes.get(scan_index) == Some(&quote_byte) {
            scan_index += 1;
        } else {
            let mut opening_slashes = 0usize;
            while cursor >= 2 + opening_slashes && bytes[cursor - 2 - opening_slashes] == b'\\' {
                opening_slashes += 1;
            }
            if opening_slashes % 2 == 1
                && bytes
                    .get(scan_index..scan_index.saturating_add(opening_slashes))
                    .is_some_and(|slice| slice.iter().all(|byte| *byte == b'\\'))
                && bytes.get(scan_index.saturating_add(opening_slashes)) == Some(&quote_byte)
            {
                scan_index += opening_slashes + 1;
            }
        }
    }
    while scan_index < bytes.len() && bytes[scan_index].is_ascii_whitespace() {
        scan_index += 1;
    }
    if scan_index >= bytes.len() || (bytes[scan_index] != b'=' && bytes[scan_index] != b':') {
        return None;
    }
    scan_index += 1;
    while scan_index < bytes.len() && bytes[scan_index].is_ascii_whitespace() {
        scan_index += 1;
    }

    if let Some(&quote_byte) = bytes
        .get(scan_index)
        .filter(|byte| matches!(byte, b'"' | b'\''))
    {
        return match_quoted_secret_value(input, cursor, scan_index, quote_byte, output);
    }
    if let Some((slash_count, quote_byte)) = detect_escaped_quote(bytes, scan_index) {
        return match_escaped_quoted_secret_value(
            input,
            cursor,
            scan_index,
            slash_count,
            quote_byte,
            output,
        );
    }

    if matched_key.eq_ignore_ascii_case("authorization") {
        if let Some(next_after_scheme) =
            match_authorization_header_value(input, cursor, scan_index, output)
        {
            return Some(next_after_scheme);
        }
    }

    let value_start = scan_index;
    let value_end = advance_unquoted_secret_value(bytes, value_start);
    if value_end == value_start {
        return None;
    }

    output.push_str(&input[cursor..value_start]);
    output.push_str(REDACTED_MARKER);
    Some(value_end)
}

/// Attempts to match and redact `://user:password@` anchored on `"://"` at `cursor` when
/// immediately preceded by an RFC 3986 ASCII scheme containing at least one ASCII letter.
fn match_url_userinfo(
    input: &str,
    cursor: usize,
    was_pre_truncated: bool,
    output: &mut String,
) -> Option<usize> {
    let bytes = input.as_bytes();
    if cursor == 0 || bytes.get(cursor..cursor + 3) != Some(b"://") {
        return None;
    }
    if !has_preceding_rfc3986_scheme(bytes, cursor) {
        return None;
    }

    let authority_start = cursor + 3;
    let authority_tail = input.get(authority_start..)?;
    let stop = authority_tail
        .bytes()
        .position(|byte| {
            byte.is_ascii_whitespace() || matches!(byte, b'/' | b'?' | b'#' | b'"' | b'\'')
        })
        .unwrap_or(authority_tail.len());
    let authority = &authority_tail[..stop];

    if let Some(at_index) = authority.rfind('@') {
        let userinfo = &authority[..at_index];
        let colon_index = userinfo.find(':')?;
        output.push_str(&input[cursor..=(authority_start + colon_index)]);
        output.push_str(REDACTED_MARKER);
        output.push('@');
        return Some(authority_start + at_index + 1);
    }

    if was_pre_truncated
        && authority_start + stop == bytes.len()
        && (authority.len() >= MAX_TRUNCATED_AUTHORITY_BYTES || authority.contains(REDACTED_MARKER))
    {
        let colon_index = authority.find(':')?;
        output.push_str(&input[cursor..=(authority_start + colon_index)]);
        output.push_str(REDACTED_MARKER);
        return Some(bytes.len());
    }

    None
}

/// Parses `<event>[ | [message="..."] [key=value ...]]` after the `[SOURCE]` bracket.
fn parse_event_and_payload(
    after_source: &str,
) -> (Option<String>, Option<String>, BTreeMap<String, String>) {
    let trimmed = after_source.trim();
    if trimmed.is_empty() {
        return (None, None, BTreeMap::new());
    }
    let (event_part, payload_part) = match trimmed.split_once(" | ") {
        Some((left, right)) => (left.trim(), Some(right.trim())),
        None => match trimmed.split_once(' ') {
            Some((left, right)) if right.contains('=') => (left.trim(), Some(right.trim())),
            _ => (trimmed, None),
        },
    };
    let event = (!event_part.is_empty()).then(|| event_part.to_owned());
    let Some(payload) = payload_part.filter(|slice| !slice.is_empty()) else {
        return (event, None, BTreeMap::new());
    };

    let mut message = None;
    let mut fields = BTreeMap::new();
    let bytes = payload.as_bytes();
    let mut cursor = 0usize;

    while cursor < bytes.len() && fields.len() < MAX_LOG_FIELD_COUNT + 1 {
        while cursor < bytes.len() && bytes[cursor].is_ascii_whitespace() {
            cursor += 1;
        }
        if cursor >= bytes.len() {
            break;
        }
        let key_start = cursor;
        while cursor < bytes.len() && bytes[cursor] != b'=' && !bytes[cursor].is_ascii_whitespace()
        {
            cursor += 1;
        }
        if cursor >= bytes.len() || bytes[cursor] != b'=' {
            while cursor < bytes.len() && !bytes[cursor].is_ascii_whitespace() {
                cursor += 1;
            }
            continue;
        }
        let key = &payload[key_start..cursor];
        cursor += 1; // skip '='
        let (value, next_cursor) = parse_payload_value(payload, cursor);
        cursor = next_cursor;
        if key == "message" && message.is_none() {
            message = Some(value);
        } else if !key.is_empty() && fields.len() < MAX_LOG_FIELD_COUNT {
            fields.insert(key.to_owned(), value);
        }
    }

    (event, message, fields)
}

/// Parses either a double-quoted escaped string or an unquoted space-delimited value from `payload`.
fn parse_payload_value(payload: &str, start: usize) -> (String, usize) {
    let bytes = payload.as_bytes();
    if bytes.get(start) == Some(&b'"') {
        let mut cursor = start + 1;
        let mut value = String::new();
        let mut escaped = false;
        while cursor < payload.len() {
            let Some(character) = payload[cursor..].chars().next() else {
                break;
            };
            cursor += character.len_utf8();
            if escaped {
                value.push(character);
                escaped = false;
                continue;
            }
            if character == '\\' {
                escaped = true;
                continue;
            }
            if character == '"' {
                break;
            }
            value.push(character);
        }
        return (value, cursor);
    }

    let mut cursor = start;
    while cursor < bytes.len() && !bytes[cursor].is_ascii_whitespace() {
        cursor += 1;
    }
    (payload[start..cursor].to_owned(), cursor)
}

/// Advances [`collapse_control_chars_bounded`] by one Unicode scalar value and returns the next scan state.
fn process_control_char(
    character: char,
    state: ControlScanState,
    previous_was_space: &mut bool,
    output: &mut String,
) -> ControlScanState {
    match state {
        ControlScanState::AfterEscape if character == '[' => return ControlScanState::InCsi,
        ControlScanState::InCsi if matches!(character, '\u{0020}'..='\u{003F}') => {
            return ControlScanState::InCsi;
        }
        ControlScanState::InCsi if matches!(character, '\u{0040}'..='\u{007E}') => {
            return ControlScanState::Normal;
        }
        ControlScanState::AfterEscape | ControlScanState::InCsi | ControlScanState::Normal => {}
    }

    if character == '\x1b' {
        return ControlScanState::AfterEscape;
    }
    if character == '\u{009B}' {
        return ControlScanState::InCsi;
    }
    if is_forbidden_control_or_bidi(character) {
        if (character.is_ascii_control() || character == '\u{0085}') && !*previous_was_space {
            output.push(' ');
            *previous_was_space = true;
        }
        return ControlScanState::Normal;
    }

    output.push(character);
    *previous_was_space = character == ' ';
    ControlScanState::Normal
}

/// Quotes and escapes an already sanitized single-line field value when delimiters are present.
fn quote_cleaned_value(cleaned: &str, always_quote: bool) -> String {
    let needs_quotes = always_quote
        || cleaned.is_empty()
        || cleaned
            .bytes()
            .any(|byte| byte.is_ascii_whitespace() || matches!(byte, b'"' | b'=' | b'|' | b'\\'));
    if !needs_quotes {
        return cleaned.to_owned();
    }

    let mut quoted = String::with_capacity(cleaned.len() + 2);
    quoted.push('"');
    for character in cleaned.chars() {
        if character == '"' || character == '\\' {
            quoted.push('\\');
        }
        quoted.push(character);
    }
    quoted.push('"');
    quoted
}

/// Scans `input` once in `O(N)` time, redacting URL userinfo, auth headers/tokens, and secret keys.
///
/// When `emit_limit` is `Some(limit)`, stops starting new matches or emitting literal characters once
/// `cursor >= limit` while still allowing patterns starting before `limit` to inspect the full tail.
fn redact_patterns_single_pass(
    input: &str,
    was_pre_truncated: bool,
    emit_limit: Option<usize>,
) -> String {
    let stop_at = emit_limit.map_or(input.len(), |limit| limit.min(input.len()));
    let mut output = String::with_capacity(stop_at);
    let mut cursor = 0;

    while cursor < stop_at {
        if let Some(next) = match_url_userinfo(input, cursor, was_pre_truncated, &mut output) {
            cursor = next;
            continue;
        }
        if let Some(next) = match_secret_kv(input, cursor, &mut output) {
            cursor = next;
            continue;
        }
        if let Some(next) = match_auth_scheme(input, cursor, &mut output) {
            cursor = next;
            continue;
        }
        let Some(character) = input[cursor..].chars().next() else {
            break;
        };
        output.push(character);
        cursor += character.len_utf8();
    }
    output
}

/// Replaces all non-empty registered secrets in `stage` in a single left-to-right pass (preferring
/// the longest match at each offset) without re-scanning emitted [`REDACTED_MARKER`] placeholders
/// or matching inside `protected` spans. Maps an optional `source_limit` byte offset forward.
fn redact_registered_secrets<'a>(
    stage: Cow<'a, str>,
    secrets: &[String],
    protected: &[(usize, usize)],
    source_limit: Option<usize>,
) -> SecretRedactionOutcome<'a> {
    if secrets.is_empty() || stage.is_empty() {
        return SecretRedactionOutcome {
            mapped_limit: source_limit,
            protected_ranges: Vec::new(),
            text: stage,
        };
    }

    let input = stage.as_ref();
    let mut candidates: Vec<(&str, usize)> = Vec::new();
    for secret in secrets {
        if secret.is_empty() {
            continue;
        }
        if let Some(position) = find_next_unprotected_secret(input, secret, 0, protected) {
            candidates.push((secret.as_str(), position));
        }
    }
    if candidates.is_empty() {
        return SecretRedactionOutcome {
            mapped_limit: source_limit,
            protected_ranges: Vec::new(),
            text: stage,
        };
    }

    let mut output = String::with_capacity(input.len());
    let mut emitted_protected = Vec::new();
    let mut cursor = 0usize;
    let mut mapped_limit: Option<usize> = None;

    while let Some(&(matched_secret, match_start)) = candidates
        .iter()
        .min_by_key(|&&(secret, position)| (position, Reverse(secret.len())))
    {
        if let Some(limit) = source_limit {
            if mapped_limit.is_none() && limit <= match_start {
                mapped_limit = Some(output.len().saturating_add(limit.saturating_sub(cursor)));
            }
        }
        output.push_str(&input[cursor..match_start]);
        let marker_start = output.len();
        output.push_str(REDACTED_MARKER);
        emitted_protected.push((marker_start, output.len()));
        cursor = match_start + matched_secret.len();

        if let Some(limit) = source_limit {
            if mapped_limit.is_none() && limit <= cursor {
                mapped_limit = Some(output.len());
            }
        }

        let mut candidate_index = 0usize;
        while candidate_index < candidates.len() {
            let (secret, position) = candidates[candidate_index];
            if position >= cursor {
                candidate_index += 1;
                continue;
            }
            if let Some(next_position) =
                find_next_unprotected_secret(input, secret, cursor, protected)
            {
                candidates[candidate_index].1 = next_position;
                candidate_index += 1;
            } else {
                candidates.swap_remove(candidate_index);
            }
        }
    }

    if let Some(limit) = source_limit {
        if mapped_limit.is_none() {
            mapped_limit = Some(output.len().saturating_add(limit.saturating_sub(cursor)));
        }
    }
    output.push_str(&input[cursor..]);
    SecretRedactionOutcome {
        mapped_limit,
        protected_ranges: emitted_protected,
        text: Cow::Owned(output),
    }
}

/// Sanitizes `raw` using a bounded lookahead window so secrets and URL credentials straddling
/// `max_bytes` are redacted before clamping the final output to `max_bytes`.
fn sanitize_bounded_log_value(raw: &str, max_bytes: usize, secrets: &[String]) -> String {
    if raw.is_empty() || max_bytes == 0 {
        return String::new();
    }

    let max_secret_bytes = secrets
        .iter()
        .map(String::len)
        .max()
        .unwrap_or(0)
        .min(MAX_LOG_SECRET_LOOKAHEAD_BYTES);
    let lookahead_bytes =
        MAX_LOG_PRE_SANITIZE_SLACK_BYTES.max(max_secret_bytes.saturating_add(256));
    let cleaned_limit = max_bytes.saturating_add(lookahead_bytes);

    if raw.len() <= cleaned_limit {
        let sanitized = sanitize_log_text_with_truncation_flag(raw, secrets, false);
        return truncate_utf8(&sanitized, max_bytes).to_owned();
    }

    let raw_scan_limit = cleaned_limit.saturating_mul(MAX_LOG_RAW_SCAN_MULTIPLIER);
    let raw_window = truncate_utf8(raw, raw_scan_limit);
    let hit_raw_limit = raw_window.len() < raw.len();
    let pass_one = redact_registered_secrets(Cow::Borrowed(raw_window), secrets, &[], None);
    let collapsed = collapse_control_chars_bounded(
        pass_one.text.as_ref(),
        cleaned_limit,
        &pass_one.protected_ranges,
    );

    let was_pre_truncated = hit_raw_limit || collapsed.hit_limit;
    let safe_source_limit = if was_pre_truncated {
        let limit = truncate_utf8(
            &collapsed.text,
            collapsed.text.len().saturating_sub(lookahead_bytes),
        )
        .len();
        if limit == 0 {
            return String::new();
        }
        Some(limit)
    } else {
        None
    };

    let pass_two = redact_registered_secrets(
        Cow::Owned(collapsed.text),
        secrets,
        &collapsed.protected_ranges,
        safe_source_limit,
    );
    let sanitized = redact_patterns_single_pass(
        pass_two.text.as_ref(),
        was_pre_truncated,
        pass_two.mapped_limit,
    );
    truncate_utf8(&sanitized, max_bytes).to_owned()
}

/// Sanitizes an event name into a single-line bounded token (`<domain>.<action>`).
fn sanitize_event_token(raw_event: &str, secrets: &[String]) -> String {
    let sanitized = sanitize_bounded_log_value(raw_event.trim(), MAX_LOG_EVENT_BYTES, secrets);
    let mut token = String::with_capacity(sanitized.len().min(MAX_LOG_EVENT_BYTES));
    for byte in sanitized.bytes() {
        if token.len() >= MAX_LOG_EVENT_BYTES {
            break;
        }
        if byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'_' | b'-' | b':') {
            token.push(char::from(byte));
        } else if !token.is_empty() && !token.ends_with('_') {
            token.push('_');
        }
    }
    let trimmed = token.trim_matches('_');
    if trimmed.is_empty() {
        "event".to_owned()
    } else {
        trimmed.to_owned()
    }
}

/// Redacts raw secrets, collapses control/ANSI/`BiDi` characters, re-runs secret redaction, and
/// applies single-pass credential pattern redaction.
fn sanitize_log_text_with_truncation_flag(
    input: &str,
    secrets: &[String],
    was_pre_truncated: bool,
) -> String {
    if input.is_empty() {
        return String::new();
    }

    let pass_one = redact_registered_secrets(Cow::Borrowed(input), secrets, &[], None);
    let stage = if contains_control_or_escape(pass_one.text.as_ref()) {
        let collapsed = collapse_control_chars_bounded(
            pass_one.text.as_ref(),
            usize::MAX,
            &pass_one.protected_ranges,
        );
        redact_registered_secrets(
            Cow::Owned(collapsed.text),
            secrets,
            &collapsed.protected_ranges,
            None,
        )
        .text
    } else {
        pass_one.text
    };

    redact_patterns_single_pass(stage.as_ref(), was_pre_truncated, None)
}

#[cfg(test)]
mod tests {
    use super::super::types::LogSubsystem;
    use super::*;

    #[test]
    fn sanitize_redacts_secrets_headers_userinfo_and_prevents_newline_injection() {
        let secrets = vec!["super-secret-value-42".to_owned()];
        let raw = "Authorization: Bearer tok_abc123456 https://alice:hunter2@dav.example.com/vault password=my_pw super-secret-value-42";
        let sanitized = sanitize_log_text(raw, &secrets);

        assert!(!sanitized.contains("tok_abc123456"));
        assert!(!sanitized.contains("hunter2"));
        assert!(!sanitized.contains("my_pw"));
        assert!(!sanitized.contains("super-secret-value-42"));
        assert!(sanitized.contains("https://alice:[REDACTED]@dav.example.com/vault"));
        assert!(sanitized.contains("[REDACTED]"));

        let mut fields = BTreeMap::new();
        fields.insert("password".to_owned(), "do-not-leak".to_owned());
        fields.insert("cookie".to_owned(), "sid=session-99".to_owned());
        fields.insert("private_key".to_owned(), "pem-body".to_owned());
        fields.insert(
            "note".to_owned(),
            "line1\n2026-01-01T00:00:00.000Z [ERROR] forged".to_owned(),
        );
        let entry = build_formatted_log_entry(&LogEntryFormatInput {
            event: "inspect.done",
            fields: &fields,
            level: LogLevel::Info,
            message: Some("hello\r\nworld"),
            secrets: &secrets,
            seq: 1,
            source: &LogSource::Plugin("pdf".to_owned()),
            timestamp_iso: "2026-11-28T10:20:44.123Z",
        });
        let line = &entry.text;
        assert!(!line.contains('\n') && !line.contains('\r'));
        assert!(!line.contains("do-not-leak"));
        assert!(!line.contains("session-99"));
        assert!(!line.contains("pem-body"));
        assert!(line.contains("[INFO ] [PLUGIN:pdf] inspect.done |"));
        assert!(line.contains("password=[REDACTED]"));
        assert!(line.contains("cookie=[REDACTED]"));
        assert!(line.contains("private_key=[REDACTED]"));
        assert_eq!(entry.event.as_deref(), Some("inspect.done"));
        assert_eq!(entry.message.as_deref(), Some("hello world"));
        assert_eq!(
            entry.fields.get("password").map(String::as_str),
            Some("[REDACTED]")
        );

        let parsed = parse_log_line_entry(line, 1);
        assert_eq!(parsed.level, Some(LogLevel::Info));
        assert_eq!(parsed.source_label.as_deref(), Some("PLUGIN:pdf"));
        assert_eq!(
            parsed.timestamp_utc.as_deref(),
            Some("2026-11-28T10:20:44.123Z")
        );
        assert_eq!(parsed.event.as_deref(), Some("inspect.done"));
        assert_eq!(parsed.message.as_deref(), Some("hello world"));
        assert_eq!(
            parsed.fields.get("password").map(String::as_str),
            Some("[REDACTED]")
        );
        assert!(!parsed.is_header);
    }

    #[test]
    fn sanitize_redacts_quoted_secret_values_json_keys_cookie_private_key_and_general_uri_schemes()
    {
        let cases = [
            ("password=\"hunter2\"", "password=\"[REDACTED]\""),
            ("token: 'abc123'", "token: '[REDACTED]'"),
            ("{\"password\": \"val\"}", "{\"password\": \"[REDACTED]\"}"),
            (
                "{\"cookie\": \"session=xyz\", \"private_key\": \"BEGIN-KEY\"}",
                "{\"cookie\": \"[REDACTED]\", \"private_key\": \"[REDACTED]\"}",
            ),
            (
                "cookie=sid_12345 private_key=raw_pem_secret",
                "cookie=[REDACTED] private_key=[REDACTED]",
            ),
            (
                "password=\"with \\\"escaped\\\" secret\" ok",
                "password=\"[REDACTED]\" ok",
            ),
            (
                "webdavs://alice:secret42@dav.example.com/vault",
                "webdavs://alice:[REDACTED]@dav.example.com/vault",
            ),
            (
                "postgres://admin:p@ssword@db.local:5432/app",
                "postgres://admin:[REDACTED]@db.local:5432/app",
            ),
            (
                "ftp://user:pw123@files.example.org/pub",
                "ftp://user:[REDACTED]@files.example.org/pub",
            ),
            (
                "custom+sync-1.0://bot:topsecret@sync.internal/v1",
                "custom+sync-1.0://bot:[REDACTED]@sync.internal/v1",
            ),
        ];

        for (raw, expected) in cases {
            assert_eq!(sanitize_log_text(raw, &[]), expected, "input `{raw}`");
        }
    }

    #[test]
    fn format_log_file_name_sanitizes_platform_and_vault_tokens() {
        assert_eq!(
            format_log_file_name("2026-11-28", "Linux", "My Personal Vault!"),
            "stratomicon_2026-11-28_linux_my-personal-vault.log"
        );
        assert_eq!(
            format_log_file_name("2026-11-28", "../bad", "   "),
            "stratomicon_2026-11-28_bad_app.log"
        );
    }

    #[test]
    fn sanitize_handles_multibyte_utf8_boundaries_without_panicking() {
        let registered = vec!["unmatched-secret".to_owned(), "Ü-secret-token".to_owned()];
        let cases = [
            ("projects/Übersicht", "projects/Übersicht"),
            ("äöü://user:pass@host", "äöü://user:pass@host"),
            ("12345Ü67890", "12345Ü67890"),
            ("123456Ü789012", "123456Ü789012"),
            ("123456789012Ü", "123456789012Ü"),
            ("日本語 Bearer secret123", "日本語 Bearer [REDACTED]"),
            ("αβγδεζηθ password=s3cr3t", "αβγδεζηθ password=[REDACTED]"),
            ("Authorization: äöü", "Authorization: [REDACTED]"),
            (
                "Authorization: Basic äöü",
                "Authorization: Basic [REDACTED]",
            ),
            (
                "Übersicht https://alice:secret42@example.com/notes",
                "Übersicht https://alice:[REDACTED]@example.com/notes",
            ),
            ("prefix Ü-secret-token suffix", "prefix [REDACTED] suffix"),
        ];
        for (raw, expected) in cases {
            assert_eq!(
                sanitize_log_text(raw, &registered),
                expected,
                "utf8 input `{raw}`"
            );
            assert_eq!(
                sanitize_log_text(raw, &[]),
                if raw.contains("Ü-secret-token") {
                    raw
                } else {
                    expected
                },
                "empty-secrets utf8 input `{raw}`"
            );
        }
    }

    #[test]
    fn collapse_strips_c1_ansi_csi_and_bidi_while_preserving_utf8() {
        let entry = build_formatted_log_entry(&LogEntryFormatInput {
            event: "audit.check",
            fields: &BTreeMap::new(),
            level: LogLevel::Warn,
            message: Some(
                "projects/Übersicht \x1b[31mRED\x1b[0m \u{009B}31mCSI\u{009B}0m file\u{202E}gpj.exe",
            ),
            secrets: &[],
            seq: 1,
            source: &LogSource::CoreSubsystem(LogSubsystem::Core),
            timestamp_iso: "2026-11-28T10:20:44.123Z",
        });
        let line = &entry.text;
        assert!(
            line.contains("projects/Übersicht RED CSI filegpj.exe"),
            "expected stripped ANSI/C1/BiDi with preserved UTF-8, got `{line}`"
        );
        assert!(!line.contains('\x1b'));
        assert!(!line.contains('\u{009B}'));
        assert!(!line.contains('\u{202E}'));

        let collapsed = collapse_control_chars_bounded(
            "alpha\u{0085}beta\u{0080}\u{061C}\u{200E}\u{200F}\u{2066}gamma\u{2069}\x1b[1;33m!\x1b[31",
            usize::MAX,
            &[],
        )
        .text;
        assert_eq!(collapsed, "alpha betagamma!");
    }

    #[test]
    fn secrets_and_url_credentials_straddling_truncation_boundary_must_not_leak() {
        let secret = "super-secret-webdav-password-2026".to_owned();
        let secrets = vec![secret.clone()];

        let mut fields = BTreeMap::new();
        fields.insert(
            "secret_boundary".to_owned(),
            format!("{}{secret}", "a".repeat(MAX_LOG_FIELD_VALUE_BYTES - 27)),
        );
        fields.insert(
            "url_boundary".to_owned(),
            format!(
                "{}https://alice:MyRealPassword99@dav.example.com/vault",
                "a".repeat(MAX_LOG_FIELD_VALUE_BYTES - 30)
            ),
        );
        fields.insert(
            "long_url_password".to_owned(),
            format!(
                "{}https://alice:{}@dav.example.com/vault",
                "a".repeat(MAX_LOG_FIELD_VALUE_BYTES - 22),
                "S".repeat(5_000)
            ),
        );
        fields.insert("expanded_tokens".to_owned(), "token=a ".repeat(64));
        fields.insert(
            "bidi_smuggled_secret".to_owned(),
            format!("{}{secret}", "\u{200E}".repeat(6_140)),
        );

        let message = format!(
            "{}https://alice:MsgPassword99@dav.example.com/vault",
            "b".repeat(MAX_LOG_MESSAGE_BYTES - 27)
        );

        let entry = build_formatted_log_entry(&LogEntryFormatInput {
            event: "sync.error",
            fields: &fields,
            level: LogLevel::Error,
            message: Some(&message),
            secrets: &secrets,
            seq: 1,
            source: &LogSource::CoreSubsystem(LogSubsystem::Sync),
            timestamp_iso: "2026-12-26T10:00:00.000Z",
        });

        assert!(
            !entry.text.contains("super-secret-webdav"),
            "partial registered secret leaked: {}",
            entry.text
        );
        assert!(
            !entry.text.contains("MyRealPassword99"),
            "field URL password leaked: {}",
            entry.text
        );
        assert!(
            !entry.text.contains("MsgPassword99"),
            "message URL password leaked: {}",
            entry.text
        );
        assert!(
            !entry.text.contains("SSSS"),
            "oversized URL password leaked: {}",
            entry.text
        );
        assert!(
            entry
                .fields
                .get("expanded_tokens")
                .is_some_and(|value| value.len() <= MAX_LOG_FIELD_VALUE_BYTES),
            "post-redaction field value must stay within MAX_LOG_FIELD_VALUE_BYTES"
        );
        assert!(
            entry
                .message
                .as_ref()
                .is_some_and(|value| value.len() <= MAX_LOG_MESSAGE_BYTES),
            "post-redaction message must stay within MAX_LOG_MESSAGE_BYTES"
        );
    }

    #[test]
    fn ansi_and_bidi_sequences_cannot_bypass_secret_redaction() {
        let secrets = vec!["my-secret-42".to_owned()];
        let raw = "\x1b[31mpassword\x1b[0m=hunter2 Authorization: \x1b[33mBearer tok_secret_123456 https\u{200E}://alice:urlpass99@dav.example.com/vault my-secret\u{200E}-42";

        let direct = sanitize_log_text(raw, &secrets);
        assert!(!direct.contains("hunter2"), "direct got: {direct}");
        assert!(
            !direct.contains("tok_secret_123456"),
            "direct got: {direct}"
        );
        assert!(!direct.contains("urlpass99"), "direct got: {direct}");
        assert!(!direct.contains("my-secret-42"), "direct got: {direct}");

        let entry = build_formatted_log_entry(&LogEntryFormatInput {
            event: "sync.diag",
            fields: &BTreeMap::new(),
            level: LogLevel::Warn,
            message: Some(raw),
            secrets: &secrets,
            seq: 1,
            source: &LogSource::CoreSubsystem(LogSubsystem::Sync),
            timestamp_iso: "2026-12-26T10:00:00.000Z",
        });

        assert!(!entry.text.contains("hunter2"), "entry got: {}", entry.text);
        assert!(
            !entry.text.contains("tok_secret_123456"),
            "entry got: {}",
            entry.text
        );
        assert!(
            !entry.text.contains("urlpass99"),
            "entry got: {}",
            entry.text
        );
        assert!(
            !entry.text.contains("my-secret-42"),
            "entry got: {}",
            entry.text
        );
    }

    #[test]
    fn url_userinfo_redaction_is_not_bypassed_by_preceding_scheme_chars_or_long_prefix() {
        let cases = [
            "401-https://alice:hunter2@dav.example.com/vault",
            "...https://alice:hunter2@dav.example.com/vault",
            "-https://alice:hunter2@dav.example.com/vault",
            "+https://alice:hunter2@dav.example.com/vault",
            "failed-webdav-sync-request-target-https://alice:hunter2@dav.example.com/vault",
        ];
        for raw in cases {
            let sanitized = sanitize_log_text(raw, &[]);
            assert!(
                !sanitized.contains("hunter2"),
                "password leaked for `{raw}` -> `{sanitized}`"
            );
            assert!(
                sanitized.contains("alice:[REDACTED]@dav.example.com/vault"),
                "expected redacted userinfo for `{raw}` -> `{sanitized}`"
            );
        }
    }

    #[test]
    fn escaped_json_secrets_and_quoted_authorization_tokens_are_redacted() {
        let cases = [
            r#"{"body":"{\"password\":\"hunter2\"}"}"#,
            r#"{\"body\":\"{\\\"password\\\":\\\"hunter2\\\"}\"}"#,
            r#"password=\"hunter2\""#,
            r#"password=\"with \\\"inner\\\" hunter2\" ok"#,
            r#"Authorization: Bearer "tok_abc123456""#,
            "Authorization: Basic 'dXNlcjpwYXNz'",
            r#"Authorization: Bearer \"tok_abc123456\""#,
            r#"Bearer "tok_abc123456" Basic 'dXNlcjpwYXNz'"#,
            r#"{"raw":"password=\"hunter2"}"#,
        ];
        for raw in cases {
            let sanitized = sanitize_log_text(raw, &[]);
            assert!(!sanitized.contains("hunter2"), "leaked in `{sanitized}`");
            assert!(
                !sanitized.contains("tok_abc123456"),
                "leaked in `{sanitized}`"
            );
            assert!(
                !sanitized.contains("dXNlcjpwYXNz"),
                "leaked in `{sanitized}`"
            );
        }
    }

    #[test]
    fn sanitize_bounded_log_value_must_not_leak_secrets_across_safe_length_or_redaction_shrinkage()
    {
        let secret = "super-secret-webdav-password-2026".to_owned();
        let secrets = vec![secret];
        let mut fields = BTreeMap::new();

        // Flaw 1a: pure ASCII newline padding hits hit_raw_limit && !hit_cleaned_limit,
        // truncating `@dav.example.com/vault` before pattern redaction runs.
        fields.insert(
            "newline_url_leak".to_owned(),
            format!(
                "x{}{}https://alice:TopSecretPass99@dav.example.com/vault{}",
                "\n".repeat(13_831),
                "a".repeat(475),
                "b".repeat(4_090)
            ),
        );

        // Flaw 1b: BiDi-obfuscated registered secret straddling safe_length.
        fields.insert(
            "bidi_secret_leak".to_owned(),
            format!(
                "{}{}super-secret-webdav-\u{200E}password-2026{}",
                "\u{200E}".repeat(4_610),
                "a".repeat(475),
                "b".repeat(4_100)
            ),
        );

        // Flaw 2: pure ASCII redaction shrinkage pulls URL sliced at cleaned_limit into 0..512.
        fields.insert(
            "shrinkage_url_leak".to_owned(),
            format!(
                "password={} https://alice:RealPassword99@dav.example.com/vault",
                "X".repeat(4_570)
            ),
        );

        let entry = build_formatted_log_entry(&LogEntryFormatInput {
            event: "sync.error",
            fields: &fields,
            level: LogLevel::Error,
            message: None,
            secrets: &secrets,
            seq: 1,
            source: &LogSource::CoreSubsystem(LogSubsystem::Sync),
            timestamp_iso: "2026-12-27T00:00:00.000Z",
        });

        assert!(
            !entry.text.contains("TopSecretPass99"),
            "leaked newline URL password: {}",
            entry.text
        );
        assert!(
            !entry.text.contains("super-secret-webdav-password"),
            "leaked BiDi-obfuscated secret: {}",
            entry.text
        );
        assert!(
            !entry.text.contains("RealPassword99"),
            "leaked shrinkage URL password: {}",
            entry.text
        );

        // Bonus edge case: large registered secret shrinking inside a truncated URL authority.
        let long_secret = "S".repeat(4_000);
        let long_secrets = vec![long_secret.clone()];
        let mut long_fields = BTreeMap::new();
        long_fields.insert(
            "shrunk_url_authority_leak".to_owned(),
            format!(
                "{}https://alice:{long_secret}{}@dav.example.com/vault",
                "a".repeat(500),
                "TailSecret99".repeat(25)
            ),
        );
        let long_entry = build_formatted_log_entry(&LogEntryFormatInput {
            event: "sync.error",
            fields: &long_fields,
            level: LogLevel::Error,
            message: None,
            secrets: &long_secrets,
            seq: 2,
            source: &LogSource::CoreSubsystem(LogSubsystem::Sync),
            timestamp_iso: "2026-12-27T00:00:00.000Z",
        });
        assert!(
            !long_entry.text.contains("TailSecret99"),
            "leaked truncated shrunk-authority URL password: {}",
            long_entry.text
        );
    }

    #[test]
    fn standalone_bearer_and_basic_escaped_or_truncated_quoted_tokens_must_be_redacted() {
        let escaped_json = r#"{"error":"rejected Bearer \"tok_abc123456\" and Basic \'dXNlcjpwYXNz\' and Bearer \\\"tok_nested99\\\""}"#;
        let sanitized_escaped = sanitize_log_text(escaped_json, &[]);
        assert!(
            !sanitized_escaped.contains("tok_abc123456"),
            "escaped quoted Bearer leaked: {sanitized_escaped}"
        );
        assert!(
            !sanitized_escaped.contains("dXNlcjpwYXNz"),
            "escaped quoted Basic leaked: {sanitized_escaped}"
        );
        assert!(
            !sanitized_escaped.contains("tok_nested99"),
            "triple-escaped quoted Bearer leaked: {sanitized_escaped}"
        );

        let truncated_quote = r#"upstream rejected Bearer "tok_abc123456"#;
        let sanitized_truncated = sanitize_log_text(truncated_quote, &[]);
        assert!(
            !sanitized_truncated.contains("tok_abc123456"),
            "unterminated quoted Bearer leaked: {sanitized_truncated}"
        );

        let truncated_escaped_json = r#"{"raw":"Bearer \"tok_json_cut99"}"#;
        let sanitized_escaped_truncated = sanitize_log_text(truncated_escaped_json, &[]);
        assert!(
            !sanitized_escaped_truncated.contains("tok_json_cut99"),
            "unterminated escaped-quote Bearer in JSON leaked: {sanitized_escaped_truncated}"
        );

        // Multi-word quoted phrases must not be falsely redacted.
        assert_eq!(
            sanitize_log_text(r#"Basic "authentication failed""#, &[]),
            r#"Basic "authentication failed""#
        );
        assert_eq!(
            sanitize_log_text(r#"Basic \"authentication failed\""#, &[]),
            r#"Basic \"authentication failed\""#
        );

        let mut fields = BTreeMap::new();
        fields.insert(
            "long_quoted_bearer".to_owned(),
            format!("{} Bearer \"{}\"", "a".repeat(489), "T".repeat(4_500)),
        );
        fields.insert(
            "long_escaped_bearer".to_owned(),
            format!("{} Bearer \\\"{}\\\"", "a".repeat(489), "E".repeat(4_500)),
        );
        let entry = build_formatted_log_entry(&LogEntryFormatInput {
            event: "sync.error",
            fields: &fields,
            level: LogLevel::Error,
            message: None,
            secrets: &[],
            seq: 1,
            source: &LogSource::CoreSubsystem(LogSubsystem::Sync),
            timestamp_iso: "2026-12-27T00:00:00.000Z",
        });
        assert!(
            !entry.text.contains("TTTTTTTTTT"),
            "long quoted Bearer leaked across cleaned_limit truncation: {}",
            entry.text
        );
        assert!(
            !entry.text.contains("EEEEEEEEEE"),
            "long escaped quoted Bearer leaked across cleaned_limit truncation: {}",
            entry.text
        );
    }

    #[test]
    fn redact_registered_secrets_must_not_rematch_redacted_marker_or_amplify_exponentially() {
        let two_secrets = vec!["my-webdav-password-2026".to_owned(), "ACT".to_owned()];
        assert_eq!(
            sanitize_log_text("my-webdav-password-2026", &two_secrets),
            "[REDACTED]",
            "shorter secrets must not re-redact inside already emitted [REDACTED] markers"
        );
        assert_eq!(
            sanitize_log_text("my-webdav-password-2026\nnext", &two_secrets),
            "[REDACTED] next",
            "pass 2 must not re-redact inside pass 1 [REDACTED] markers"
        );

        // Unsorted secret order must still prefer longest match without re-matching markers.
        let unsorted_secrets = vec!["ACT".to_owned(), "my-webdav-password-2026".to_owned()];
        assert_eq!(
            sanitize_log_text("my-webdav-password-2026", &unsorted_secrets),
            "[REDACTED]"
        );

        let substrings_17: Vec<String> = [
            "REDACTED", "AC", "CT", "DA", "D]", "ED", "RE", "TE", "[R", "A", "C", "D", "E", "R",
            "T", "[", "]",
        ]
        .into_iter()
        .map(str::to_owned)
        .collect();
        let sanitized = sanitize_log_text("REDACTED", &substrings_17);
        assert_eq!(
            sanitized,
            "[REDACTED]",
            "8-byte input amplified to {} bytes under 17 registered secrets",
            sanitized.len()
        );
        let sanitized_with_newline = sanitize_log_text("REDACTED\n", &substrings_17);
        assert_eq!(
            sanitized_with_newline,
            "[REDACTED] ",
            "newline pass amplified input to {} bytes under 17 registered secrets",
            sanitized_with_newline.len()
        );
    }

    #[test]
    fn registered_secret_substring_inside_credential_must_not_break_pattern_redaction() {
        let secrets = vec!["MyPass99".to_owned()];

        let cases = [
            ("password=MyPass99-rotated2026", "rotated2026"),
            (
                "Authorization: Bearer tok_MyPass99_secret_tail",
                "secret_tail",
            ),
            ("Bearer MyPass99_secret_tail", "secret_tail"),
            ("Bearer \"MyPass99_secret_tail\"", "secret_tail"),
            (r#"Bearer \"MyPass99_secret_tail\""#, "secret_tail"),
            ("password=\x1bMyPass99-rotated2026", "rotated2026"),
            ("password=\x1b[31MyPass99-rotated2026", "rotated2026"),
        ];

        for (raw, leaked_suffix) in cases {
            let sanitized = sanitize_log_text(raw, &secrets);
            assert!(
                !sanitized.contains(leaked_suffix),
                "registering substring secret leaked `{leaked_suffix}` for `{raw}` -> `{sanitized}`"
            );
        }

        assert_eq!(
            sanitize_log_text("[password=MyPass99]", &secrets),
            "[password=[REDACTED]]",
            "outer bracket delimiter around secret kv must remain intact"
        );
        assert_eq!(
            sanitize_log_text("Bearer MyPass99_secret_tail trailing text", &secrets),
            "Bearer [REDACTED] trailing text",
            "trailing prose after redacted auth token must remain intact"
        );
    }

    #[test]
    fn sanitize_redacts_composite_secret_keys_while_preserving_safe_metadata_keys() {
        let mut fields = BTreeMap::new();
        fields.insert("access_token".to_owned(), "tok_live_12345".to_owned());
        fields.insert("refresh_token".to_owned(), "ref_live_67890".to_owned());
        fields.insert("webdav_password".to_owned(), "dav_pass_999".to_owned());
        fields.insert("client_secret".to_owned(), "cli_sec_abc".to_owned());
        fields.insert("session_cookie".to_owned(), "sid=xyz".to_owned());
        fields.insert("x_api_key".to_owned(), "k_secret_42".to_owned());
        fields.insert("signing_key".to_owned(), "sig_secret_77".to_owned());
        fields.insert("has_credentials".to_owned(), "true".to_owned());
        fields.insert("auth_enabled".to_owned(), "false".to_owned());
        fields.insert("credentials_cleared".to_owned(), "true".to_owned());
        fields.insert("token_count".to_owned(), "3".to_owned());

        let entry = build_formatted_log_entry(&LogEntryFormatInput {
            event: "sync.auth_check",
            fields: &fields,
            level: LogLevel::Info,
            message: Some(
                "access_token=free_tok_1 webdav_password=\"free_pass_2\" client_secret='free_sec_3' has_credentials=true",
            ),
            secrets: &[],
            seq: 1,
            source: &LogSource::CoreSubsystem(LogSubsystem::Sync),
            timestamp_iso: "2026-12-28T10:00:00.000Z",
        });

        for leaked in [
            "tok_live_12345",
            "ref_live_67890",
            "dav_pass_999",
            "cli_sec_abc",
            "sid=xyz",
            "k_secret_42",
            "sig_secret_77",
            "free_tok_1",
            "free_pass_2",
            "free_sec_3",
        ] {
            assert!(
                !entry.text.contains(leaked),
                "composite secret leaked `{leaked}` in `{}`",
                entry.text
            );
        }
        assert_eq!(
            entry.fields.get("has_credentials").map(String::as_str),
            Some("true")
        );
        assert_eq!(
            entry.fields.get("auth_enabled").map(String::as_str),
            Some("false")
        );
        assert_eq!(
            entry.fields.get("credentials_cleared").map(String::as_str),
            Some("true")
        );
        assert_eq!(
            entry.fields.get("token_count").map(String::as_str),
            Some("3")
        );
        assert!(
            entry.text.contains("has_credentials=true"),
            "safe boolean predicate must stay readable in message: {}",
            entry.text
        );
    }

    #[test]
    fn message_field_round_trips_symmetrically_between_memory_and_disk_parse() {
        let mut fields = BTreeMap::new();
        fields.insert("alpha".to_owned(), "1".to_owned());
        fields.insert("message".to_owned(), "promoted from field".to_owned());

        let entry = build_formatted_log_entry(&LogEntryFormatInput {
            event: "core.roundtrip",
            fields: &fields,
            level: LogLevel::Info,
            message: None,
            secrets: &[],
            seq: 7,
            source: &LogSource::CoreSubsystem(LogSubsystem::Core),
            timestamp_iso: "2026-12-28T10:00:00.000Z",
        });
        let reparsed = parse_log_line_entry(&entry.text, 7);
        assert_eq!(entry.message.as_deref(), Some("promoted from field"));
        assert!(!entry.fields.contains_key("message"));
        assert_eq!(entry, reparsed);
    }
}
