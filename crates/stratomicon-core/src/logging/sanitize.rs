// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Single-pass `O(N)` secret sanitizer, control-character scanner, diagnostic line formatter,
//! `@meta` header serializer, and structured line parser (zero disk I/O).

use std::borrow::Cow;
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

/// Maximum ASCII byte length scanned for an RFC 3986 URI scheme prefix.
const MAX_URI_SCHEME_BYTES: usize = 32;

/// Minimum credential token byte length required before redacting free-text auth schemes.
const MIN_AUTH_TOKEN_BYTES: usize = 6;

/// Redaction placeholder replacing sensitive credential and token substrings.
const REDACTED_MARKER: &str = "[REDACTED]";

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

/// ASCII prefixes introducing secret key-value assignments inside free text.
const SECRET_KV_PREFIXES: &[&str] = &[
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

/// Single-pass scanner state for stripping ANSI and 8-bit CSI escape sequences.
#[derive(Clone, Copy, Eq, PartialEq)]
enum ControlScanState {
    AfterEscape,
    InCsi,
    Normal,
}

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
            let truncated = truncate_utf8(trimmed_message, MAX_LOG_MESSAGE_BYTES);
            let cleaned_message = collapse_control_chars(&sanitize_log_text(truncated, secrets));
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
        line.push_str(if has_payload { " " } else { " | " });
        has_payload = true;
        line.push_str(&safe_key);
        line.push('=');
        if is_secret_field_key(&safe_key) {
            line.push_str(REDACTED_MARKER);
            sanitized_fields.insert(safe_key, REDACTED_MARKER.to_owned());
        } else {
            let truncated = truncate_utf8(value, MAX_LOG_FIELD_VALUE_BYTES);
            let cleaned_value = collapse_control_chars(&sanitize_log_text(truncated, secrets));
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
    let safe_vault = format_field_value(&metadata.vault_id, &[], false);
    let safe_file = format_field_value(file_name, &[], false);
    let safe_start = format_field_value(&metadata.session_start_utc, &[], false);

    vec![
        LOG_HEADER_START_BANNER.to_owned(),
        format!(
            "@meta format=1 file={safe_file} app_version={safe_version} platform={safe_platform}"
        ),
        format!(
            "@meta vault={safe_vault} min_level={} include_plugins={} session_start={safe_start}",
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

/// Redacts registered secrets, credentials, tokens, and URL userinfo in a single `O(N)` pass.
#[must_use]
pub(crate) fn sanitize_log_text(input: &str, secrets: &[String]) -> String {
    if input.is_empty() {
        return String::new();
    }

    let mut stage = Cow::Borrowed(input);
    for secret in secrets {
        if !secret.is_empty() && stage.contains(secret.as_str()) {
            stage = Cow::Owned(stage.replace(secret.as_str(), REDACTED_MARKER));
        }
    }

    redact_patterns_single_pass(stage.as_ref())
}

/// Replaces control characters with collapsed spaces and strips ANSI CSI, C1, and `BiDi` overrides.
fn collapse_control_chars(input: &str) -> String {
    let mut output = String::with_capacity(input.len());
    let mut previous_was_space = false;
    let mut state = ControlScanState::Normal;

    for character in input.chars() {
        state = process_control_char(character, state, &mut previous_was_space, &mut output);
    }
    output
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

/// Formats and optionally quotes a sanitized structured field value.
fn format_field_value(raw: &str, secrets: &[String], always_quote: bool) -> String {
    let cleaned = collapse_control_chars(&sanitize_log_text(raw, secrets));
    quote_cleaned_value(&cleaned, always_quote)
}

/// Returns true when `byte` is permitted inside an RFC 3986 URI scheme after the initial letter.
const fn is_rfc3986_scheme_char(byte: u8) -> bool {
    byte.is_ascii_alphanumeric() || matches!(byte, b'+' | b'-' | b'.')
}

/// Returns true when `key` identifies a sensitive secret field name.
fn is_secret_field_key(key: &str) -> bool {
    SECRET_FIELD_KEYS
        .iter()
        .any(|secret_key| key.eq_ignore_ascii_case(secret_key))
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
    let mut token_end = token_start;
    while token_end < bytes.len() && is_token_byte(bytes[token_end]) {
        token_end += 1;
    }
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
    let mut token_end = token_start;
    while token_end < bytes.len() && !is_secret_value_delimiter(bytes[token_end]) {
        token_end += 1;
    }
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

/// Attempts to match and redact `password=...`, `password="..."`, `token: '...'`, JSON `"password": "val"`,
/// `cookie=...`, `private_key=...`, and `authorization:...` at `cursor`.
fn match_secret_kv(input: &str, cursor: usize, output: &mut String) -> Option<usize> {
    let bytes = input.as_bytes();
    if !is_word_boundary(bytes, cursor) {
        return None;
    }
    let tail_bytes = bytes.get(cursor..)?;
    let matched_key = SECRET_KV_PREFIXES.iter().find(|prefix| {
        let prefix_bytes = prefix.as_bytes();
        tail_bytes.len() > prefix_bytes.len()
            && tail_bytes
                .get(..prefix_bytes.len())
                .is_some_and(|slice| slice.eq_ignore_ascii_case(prefix_bytes))
            && !tail_bytes
                .get(prefix_bytes.len())
                .is_some_and(|next| next.is_ascii_alphanumeric() || *next == b'_')
    })?;

    let mut scan_index = cursor + matched_key.len();
    // Consume matching closing quote on JSON/quoted keys such as `"password": "val"`.
    if cursor > 0
        && matches!(bytes[cursor - 1], b'"' | b'\'')
        && bytes.get(scan_index) == Some(&bytes[cursor - 1])
    {
        scan_index += 1;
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

    if let Some(&quote_byte) = bytes.get(scan_index).filter(|b| matches!(b, b'"' | b'\'')) {
        return match_quoted_secret_value(input, cursor, scan_index, quote_byte, output);
    }

    if matched_key.eq_ignore_ascii_case("authorization") {
        if let Some(next_after_scheme) =
            match_authorization_header_value(input, cursor, scan_index, output)
        {
            return Some(next_after_scheme);
        }
    }

    let value_start = scan_index;
    while scan_index < bytes.len() && !is_secret_value_delimiter(bytes[scan_index]) {
        scan_index += 1;
    }
    if scan_index == value_start {
        return None;
    }

    output.push_str(&input[cursor..value_start]);
    output.push_str(REDACTED_MARKER);
    Some(scan_index)
}

/// Attempts to match and redact `<scheme>://user:password@` for any RFC 3986 scheme at `cursor`.
fn match_url_userinfo(input: &str, cursor: usize, output: &mut String) -> Option<usize> {
    let bytes = input.as_bytes();
    if cursor > 0 && is_rfc3986_scheme_char(bytes[cursor - 1]) {
        return None;
    }
    if !bytes.get(cursor).is_some_and(u8::is_ascii_alphabetic) {
        return None;
    }

    let mut scheme_end = cursor + 1;
    let scheme_limit = bytes.len().min(cursor + MAX_URI_SCHEME_BYTES);
    while scheme_end < scheme_limit && is_rfc3986_scheme_char(bytes[scheme_end]) {
        scheme_end += 1;
    }
    if bytes.get(scheme_end..scheme_end + 3) != Some(b"://") {
        return None;
    }

    let authority_start = scheme_end + 3;
    let authority_tail = input.get(authority_start..)?;
    let stop = authority_tail
        .bytes()
        .position(|byte| {
            byte.is_ascii_whitespace() || matches!(byte, b'/' | b'?' | b'#' | b'"' | b'\'')
        })
        .unwrap_or(authority_tail.len());
    let authority = &authority_tail[..stop];
    let at_index = authority.rfind('@')?;
    let userinfo = &authority[..at_index];
    let colon_index = userinfo.find(':')?;

    output.push_str(&input[cursor..=(authority_start + colon_index)]);
    output.push_str(REDACTED_MARKER);
    output.push('@');
    Some(authority_start + at_index + 1)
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

/// Advances [`collapse_control_chars`] by one Unicode scalar value and returns the next scan state.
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
fn redact_patterns_single_pass(input: &str) -> String {
    let mut output = String::with_capacity(input.len());
    let mut cursor = 0;

    while cursor < input.len() {
        if let Some(next) = match_url_userinfo(input, cursor, &mut output) {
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

/// Sanitizes an event name into a single-line bounded token (`<domain>.<action>`).
fn sanitize_event_token(raw_event: &str, secrets: &[String]) -> String {
    let sanitized = collapse_control_chars(&sanitize_log_text(raw_event.trim(), secrets));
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

/// Sanitizes a structured field key into safe ASCII identifier characters.
fn sanitize_field_key(raw_key: &str) -> String {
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

        let collapsed = collapse_control_chars(
            "alpha\u{0085}beta\u{0080}\u{061C}\u{200E}\u{200F}\u{2066}gamma\u{2069}\x1b[1;33m!\x1b[31",
        );
        assert_eq!(collapsed, "alpha betagamma!");
    }
}
