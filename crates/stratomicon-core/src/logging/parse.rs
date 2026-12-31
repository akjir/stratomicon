// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Structured single-line diagnostic log parser converting raw daily log lines into classified
//! [`LogLineEntry`] snapshots.

use std::collections::BTreeMap;

use super::types::{is_header_line, LogLevel, LogLineEntry, MAX_LOG_FIELD_COUNT};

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

#[cfg(test)]
mod tests {
    use super::super::format::{build_formatted_log_entry, LogEntryFormatInput};
    use super::super::types::{LogSource, LogSubsystem};
    use super::*;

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
