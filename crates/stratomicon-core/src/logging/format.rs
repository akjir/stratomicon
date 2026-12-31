// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Structured single-line diagnostic log formatter, `@meta` header serializer, and canonical daily
//! log filename builder.

use std::collections::BTreeMap;

use stratomicon_library::sanitize_slug_token;

use super::sanitize::{
    is_secret_field_key, sanitize_bounded_log_value, sanitize_event_token, sanitize_field_key,
    sanitize_log_text, REDACTED_MARKER,
};
use super::types::{
    LogLevel, LogLineEntry, LogMetadata, LogSource, LOG_FILE_PREFIX, LOG_FILE_SUFFIX,
    LOG_HEADER_END_BANNER, LOG_HEADER_START_BANNER, MAX_LOG_FIELD_COUNT, MAX_LOG_FIELD_VALUE_BYTES,
    MAX_LOG_MESSAGE_BYTES,
};

/// Initial pre-allocated byte capacity for a formatted single-line diagnostic entry.
const INITIAL_LOG_LINE_CAPACITY: usize = 128;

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

/// Formats and optionally quotes a sanitized structured field value.
fn format_field_value(raw: &str, secrets: &[String], always_quote: bool) -> String {
    let cleaned = sanitize_log_text(raw, secrets);
    quote_cleaned_value(&cleaned, always_quote)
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

#[cfg(test)]
mod tests {
    use super::*;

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
}
