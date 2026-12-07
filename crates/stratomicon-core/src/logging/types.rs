// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Pure structured diagnostic logging domain types, single-pass `O(N)` secret sanitizer,
//! deterministic line formatting, and `@meta` header serialization (zero disk I/O).

use std::borrow::Cow;
use std::collections::BTreeMap;

use stratomicon_library::{is_forbidden_control_or_bidi, sanitize_slug_token, truncate_utf8};

/// Canonical filename prefix for daily diagnostic log files.
pub const LOG_FILE_PREFIX: &str = "stratomicon_";

/// Canonical filename extension for daily diagnostic log files.
pub const LOG_FILE_SUFFIX: &str = ".log";

/// Closing delimiter line of the `@meta` diagnostic log header block.
pub const LOG_HEADER_END_BANNER: &str = "==================================";

/// Opening delimiter line of the `@meta` diagnostic log header block.
pub const LOG_HEADER_START_BANNER: &str = "=== STRATOMICON DIAGNOSTIC LOG ===";

/// Maximum permitted byte length of a single log event token.
pub const MAX_LOG_EVENT_BYTES: usize = 128;

/// Maximum permitted structured key-value fields per log entry.
pub const MAX_LOG_FIELD_COUNT: usize = 24;

/// Maximum permitted byte length of a single structured field value.
pub const MAX_LOG_FIELD_VALUE_BYTES: usize = 512;

/// Maximum permitted byte size of a single daily diagnostic log file (2 MiB).
pub const MAX_LOG_FILE_BYTES: usize = 2 * 1024 * 1024;

/// Maximum number of log lines retained in memory and on disk per daily file.
pub const MAX_LOG_LINES: usize = 5_000;

/// Maximum permitted byte length of a single free-form log message.
pub const MAX_LOG_MESSAGE_BYTES: usize = 1_024;

/// Maximum number of dynamic secrets retained simultaneously for redaction.
pub const MAX_REGISTERED_SECRETS: usize = 64;

/// Maximum retention age in UTC calendar days for local dated log files.
pub const MAX_RETAINED_LOG_DAYS: i64 = 7;

/// Maximum number of dated local log files retained per platform and vault stream.
pub const MAX_RETAINED_LOG_FILES: usize = 5;

/// Initial pre-allocated byte capacity for a formatted single-line diagnostic entry.
const INITIAL_LOG_LINE_CAPACITY: usize = 128;

/// Maximum permitted byte length of a sanitized structured field key.
const MAX_LOG_FIELD_KEY_BYTES: usize = 64;

/// Minimum credential token byte length required before redacting free-text auth schemes.
const MIN_AUTH_TOKEN_BYTES: usize = 6;

/// Redaction placeholder replacing sensitive credential and token substrings.
const REDACTED_MARKER: &str = "[REDACTED]";

/// Lowercase field keys whose values are unconditionally redacted.
const SECRET_FIELD_KEYS: &[&str] = &[
    "api_key",
    "apikey",
    "authorization",
    "credential",
    "credentials",
    "passwd",
    "password",
    "secret",
    "token",
];

/// ASCII prefixes introducing secret key-value assignments inside free text.
const SECRET_KV_PREFIXES: &[&str] = &[
    "api_key",
    "apikey",
    "authorization",
    "credentials",
    "credential",
    "password",
    "passwd",
    "secret",
    "token",
];

/// Severity level for structured diagnostic log entries.
#[derive(Clone, Copy, Debug, Default, Eq, Hash, Ord, PartialEq, PartialOrd)]
pub enum LogLevel {
    /// Fine-grained diagnostic trace for development and deep troubleshooting.
    Debug,
    /// Standard operational milestone (default threshold).
    #[default]
    Info,
    /// Recoverable anomaly, fallback, or validation warning.
    Warn,
    /// Operational failure, I/O error, or rejected action.
    Error,
    /// Unhandled crash or fatal boundary error (always recorded when logging is enabled).
    Crash,
}

impl LogLevel {
    /// Returns the canonical lowercase identifier for config and transport serialization.
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Debug => "debug",
            Self::Info => "info",
            Self::Warn => "warn",
            Self::Error => "error",
            Self::Crash => "crash",
        }
    }

    /// Parses a case-insensitive log level string.
    #[must_use]
    pub fn from_str_name(raw: &str) -> Option<Self> {
        let trimmed = raw.trim();
        if trimmed.eq_ignore_ascii_case("debug") {
            Some(Self::Debug)
        } else if trimmed.eq_ignore_ascii_case("info") {
            Some(Self::Info)
        } else if trimmed.eq_ignore_ascii_case("warn") || trimmed.eq_ignore_ascii_case("warning") {
            Some(Self::Warn)
        } else if trimmed.eq_ignore_ascii_case("error") {
            Some(Self::Error)
        } else if trimmed.eq_ignore_ascii_case("crash") {
            Some(Self::Crash)
        } else {
            None
        }
    }

    /// Returns the uppercase label used in metadata headers and filter selectors.
    #[must_use]
    pub const fn label(self) -> &'static str {
        match self {
            Self::Debug => "DEBUG",
            Self::Info => "INFO",
            Self::Warn => "WARN",
            Self::Error => "ERROR",
            Self::Crash => "CRASH",
        }
    }

    /// Returns the fixed 5-character right-padded label written inside `[LEVEL]` brackets.
    #[must_use]
    pub const fn padded_label(self) -> &'static str {
        match self {
            Self::Debug => "DEBUG",
            Self::Info => "INFO ",
            Self::Warn => "WARN ",
            Self::Error => "ERROR",
            Self::Crash => "CRASH",
        }
    }

    /// Returns the ascending numeric severity rank (`0..=4`).
    #[must_use]
    pub const fn rank(self) -> u8 {
        match self {
            Self::Debug => 0,
            Self::Info => 1,
            Self::Warn => 2,
            Self::Error => 3,
            Self::Crash => 4,
        }
    }
}

/// One pre-classified diagnostic log line included in [`LogSnapshot`].
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct LogLineEntry {
    /// True when this line belongs to the `@meta` diagnostic session header block.
    pub is_header: bool,
    /// Parsed severity level of this line, when present.
    pub level: Option<LogLevel>,
    /// Canonical source label (`CORE`, `PLUGIN:pdf`, ...), when present.
    pub source_label: Option<String>,
    /// Exact single-line formatted diagnostic text.
    pub text: String,
}

/// Session and environment metadata written to the `@meta` diagnostic log header.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct LogMetadata {
    /// Semantic core version string.
    pub app_version: String,
    /// True when plugin log emission is enabled.
    pub include_plugins: bool,
    /// Active minimum non-crash severity threshold.
    pub minimum_level: LogLevel,
    /// Target operating system slug (`linux`, `windows`, `android`).
    pub platform: String,
    /// UTC ISO-8601 session start timestamp.
    pub session_start_utc: String,
    /// Sanitized active vault identifier slug.
    pub vault_id: String,
}

/// Complete diagnostic log snapshot exposed through `CoreApi` for the `app-log` Core plugin.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct LogSnapshot {
    /// Active dated log filename (`stratomicon_<YYYY-MM-DD>_<platform>_<vault>.log`).
    pub active_file_name: String,
    /// Full local filesystem path to the active log file when disk persistence is configured.
    pub active_file_path: Option<String>,
    /// True when diagnostic logging is currently enabled in `config.nom`.
    pub enabled: bool,
    /// Total `[ERROR]` and `[CRASH]` entries across all buffered lines.
    pub error_count: usize,
    /// Compact metadata banner summary for UI display.
    pub header_summary: String,
    /// True when plugin log messages are currently accepted.
    pub include_plugins: bool,
    /// Ordered buffered diagnostic lines including `@meta` headers.
    pub lines: Vec<LogLineEntry>,
    /// Current session metadata written to the `@meta` header block.
    pub metadata: LogMetadata,
    /// Active configured minimum severity level.
    pub minimum_level: LogLevel,
    /// Sorted unique plugin IDs observed in buffered log entries.
    pub plugin_sources: Vec<String>,
    /// Monotonic counter incremented on every log append, clear, or config change.
    pub revision: u64,
    /// Total non-header entries across all buffered lines.
    pub total_entries: usize,
    /// Total `[WARN]` entries across all buffered lines.
    pub warning_count: usize,
}

/// Origin of a structured diagnostic log entry distinguishing core subsystems from verified plugins.
#[derive(Clone, Debug, Eq, Hash, Ord, PartialEq, PartialOrd)]
pub enum LogSource {
    /// First-party Stratomicon subsystem (`CORE`, `NOM`, `INDEX`, ...).
    CoreSubsystem(LogSubsystem),
    /// Verified plugin identifier emitted under `PLUGIN:<plugin_id>`.
    Plugin(String),
}

impl LogSource {
    /// Returns the bracket-padded source token aligning core subsystems to 9 characters.
    #[must_use]
    pub fn padded_label(&self) -> String {
        match self {
            Self::CoreSubsystem(subsystem) => subsystem.padded_label().to_owned(),
            Self::Plugin(plugin_id) => format!("PLUGIN:{plugin_id}"),
        }
    }
}

/// Canonical Stratomicon core architectural subsystem tag.
#[derive(Clone, Copy, Debug, Eq, Hash, Ord, PartialEq, PartialOrd)]
pub enum LogSubsystem {
    /// Core facade, config, and runtime lifecycle.
    Core,
    /// Disposable `SQLite` index and search engine.
    Index,
    /// Model Context Protocol server and tool calls.
    Mcp,
    /// `.nom` lexical scanning, parsing, and serialization.
    Nom,
    /// Plugin discovery, whitelist verification, and WASM sandbox.
    Plugin,
    /// Synchronization contracts and `WebDAV` transport.
    Sync,
    /// Tauri IPC, HTTP API, and protocol bridges.
    Transport,
    /// Shell UI and user-initiated view events.
    Ui,
}

impl LogSubsystem {
    /// Parses a case-insensitive subsystem identifier string.
    #[must_use]
    pub fn from_str_name(raw: &str) -> Option<Self> {
        let trimmed = raw.trim();
        if trimmed.eq_ignore_ascii_case("core") {
            Some(Self::Core)
        } else if trimmed.eq_ignore_ascii_case("index") {
            Some(Self::Index)
        } else if trimmed.eq_ignore_ascii_case("mcp") {
            Some(Self::Mcp)
        } else if trimmed.eq_ignore_ascii_case("nom") {
            Some(Self::Nom)
        } else if trimmed.eq_ignore_ascii_case("plugin") {
            Some(Self::Plugin)
        } else if trimmed.eq_ignore_ascii_case("sync") {
            Some(Self::Sync)
        } else if trimmed.eq_ignore_ascii_case("transport") {
            Some(Self::Transport)
        } else if trimmed.eq_ignore_ascii_case("ui") {
            Some(Self::Ui)
        } else {
            None
        }
    }

    /// Returns the fixed 9-character right-padded label written inside `[SOURCE]` brackets.
    #[must_use]
    pub const fn padded_label(self) -> &'static str {
        match self {
            Self::Core => "CORE     ",
            Self::Index => "INDEX    ",
            Self::Mcp => "MCP      ",
            Self::Nom => "NOM      ",
            Self::Plugin => "PLUGIN   ",
            Self::Sync => "SYNC     ",
            Self::Transport => "TRANSPORT",
            Self::Ui => "UI       ",
        }
    }
}

/// Single-pass scanner state for stripping ANSI and 8-bit CSI escape sequences.
#[derive(Clone, Copy, Eq, PartialEq)]
enum ControlScanState {
    AfterEscape,
    InCsi,
    Normal,
}

/// Builds the canonical dated log filename `stratomicon_<YYYY-MM-DD>_<platform>_<vault>.log`.
#[must_use]
pub fn format_log_file_name(utc_date: &str, platform: &str, vault_id: &str) -> String {
    let safe_platform = sanitize_slug_token(platform, "unknown", 24);
    let safe_vault = sanitize_slug_token(vault_id, "app", 48);
    format!("{LOG_FILE_PREFIX}{utc_date}_{safe_platform}_{safe_vault}{LOG_FILE_SUFFIX}")
}

/// Formats one structured single-line diagnostic entry with secret redaction and delimiter safety.
#[must_use]
pub fn format_log_line(
    timestamp_iso: &str,
    level: LogLevel,
    source: &LogSource,
    event: &str,
    fields: &BTreeMap<String, String>,
    message: Option<&str>,
    secrets: &[String],
) -> String {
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
    if let Some(raw_message) = message {
        let trimmed_message = raw_message.trim();
        if !trimmed_message.is_empty() {
            let truncated = truncate_utf8(trimmed_message, MAX_LOG_MESSAGE_BYTES);
            let formatted = format_field_value(truncated, secrets, true);
            line.push_str(" | message=");
            line.push_str(&formatted);
            has_payload = true;
        }
    }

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
        } else {
            let truncated = truncate_utf8(value, MAX_LOG_FIELD_VALUE_BYTES);
            line.push_str(&format_field_value(truncated, secrets, false));
        }
    }

    line
}

/// Formats the `@meta` header lines written at the top of every diagnostic log file.
#[must_use]
pub fn format_meta_header_lines(metadata: &LogMetadata, file_name: &str) -> Vec<String> {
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

/// Returns true when `line` belongs to the `@meta` header block.
#[must_use]
pub fn is_header_line(line: &str) -> bool {
    line.starts_with("===") || line.starts_with("@meta ")
}

/// Parses a single formatted diagnostic line into a pre-classified [`LogLineEntry`].
#[must_use]
pub fn parse_log_line_entry(line: &str) -> LogLineEntry {
    if is_header_line(line) {
        return LogLineEntry {
            is_header: true,
            level: None,
            source_label: None,
            text: line.to_owned(),
        };
    }

    let (level, after_level) = extract_bracket_token(line).map_or((None, line), |(token, rest)| {
        (LogLevel::from_str_name(token), rest)
    });
    let source_label = extract_bracket_token(after_level)
        .map(|(token, _)| token.trim().to_owned())
        .filter(|token| !token.is_empty());

    LogLineEntry {
        is_header: false,
        level,
        source_label,
        text: line.to_owned(),
    }
}

/// Redacts registered secrets, credentials, tokens, and URL userinfo in a single `O(N)` pass.
#[must_use]
pub fn sanitize_log_text(input: &str, secrets: &[String]) -> String {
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
    let open = input.find('[')?;
    let after_open = &input[open + 1..];
    let close = after_open.find(']')?;
    let token = &after_open[..close];
    let remainder = &after_open[close + 1..];
    Some((token, remainder))
}

/// Formats and optionally quotes a sanitized structured field value.
fn format_field_value(raw: &str, secrets: &[String], always_quote: bool) -> String {
    let cleaned = collapse_control_chars(&sanitize_log_text(raw, secrets));
    let needs_quotes = always_quote
        || cleaned.is_empty()
        || cleaned
            .bytes()
            .any(|byte| byte.is_ascii_whitespace() || matches!(byte, b'"' | b'=' | b'|' | b'\\'));
    if !needs_quotes {
        return cleaned;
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

/// Returns true when `key` identifies a sensitive secret field name.
fn is_secret_field_key(key: &str) -> bool {
    SECRET_FIELD_KEYS
        .iter()
        .any(|secret_key| key.eq_ignore_ascii_case(secret_key))
}

/// Returns true when `byte` terminates a bearer/basic token or secret value inside free text.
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
    let scheme_length = if tail_bytes.len() >= 7
        && tail_bytes
            .get(..6)
            .is_some_and(|slice| slice.eq_ignore_ascii_case(b"bearer"))
    {
        6
    } else if tail_bytes.len() >= 6
        && tail_bytes
            .get(..5)
            .is_some_and(|slice| slice.eq_ignore_ascii_case(b"basic"))
    {
        5
    } else {
        return None;
    };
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
    let scheme_length = if tail_bytes.len() >= 7
        && tail_bytes
            .get(..6)
            .is_some_and(|slice| slice.eq_ignore_ascii_case(b"bearer"))
    {
        6
    } else if tail_bytes.len() >= 6
        && tail_bytes
            .get(..5)
            .is_some_and(|slice| slice.eq_ignore_ascii_case(b"basic"))
    {
        5
    } else {
        return None;
    };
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

/// Attempts to match and redact `password=...`, `token:...`, `authorization:...` at `cursor`.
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
    })?;

    let mut scan_index = cursor + matched_key.len();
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

/// Attempts to match and redact `http(s)://user:password@` at `cursor`.
fn match_url_userinfo(input: &str, cursor: usize, output: &mut String) -> Option<usize> {
    let tail_bytes = input.as_bytes().get(cursor..)?;
    let scheme_length = if tail_bytes
        .get(..8)
        .is_some_and(|slice| slice.eq_ignore_ascii_case(b"https://"))
    {
        8
    } else if tail_bytes
        .get(..7)
        .is_some_and(|slice| slice.eq_ignore_ascii_case(b"http://"))
    {
        7
    } else {
        return None;
    };

    let authority_start = cursor + scheme_length;
    let authority_tail = &input[authority_start..];
    let stop = authority_tail
        .bytes()
        .position(|byte| byte.is_ascii_whitespace() || matches!(byte, b'/' | b'?' | b'#' | b'"'))
        .unwrap_or(authority_tail.len());
    let authority = &authority_tail[..stop];
    let at_index = authority.find('@')?;
    let userinfo = &authority[..at_index];
    let colon_index = userinfo.find(':')?;

    output.push_str(&input[cursor..=(authority_start + colon_index)]);
    output.push_str(REDACTED_MARKER);
    output.push('@');
    Some(authority_start + at_index + 1)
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
    use super::*;

    #[test]
    fn log_level_and_subsystem_round_trip_all_variants() {
        let levels = [
            ("debug", LogLevel::Debug),
            ("INFO", LogLevel::Info),
            ("warn", LogLevel::Warn),
            ("warning", LogLevel::Warn),
            ("ERROR", LogLevel::Error),
            ("crash", LogLevel::Crash),
        ];
        for (raw, expected) in levels {
            assert_eq!(LogLevel::from_str_name(raw), Some(expected), "level {raw}");
        }
        assert_eq!(LogLevel::from_str_name("unknown"), None);

        let subsystems = [
            ("core", LogSubsystem::Core),
            ("index", LogSubsystem::Index),
            ("mcp", LogSubsystem::Mcp),
            ("nom", LogSubsystem::Nom),
            ("plugin", LogSubsystem::Plugin),
            ("sync", LogSubsystem::Sync),
            ("transport", LogSubsystem::Transport),
            ("ui", LogSubsystem::Ui),
        ];
        for (raw, expected) in subsystems {
            assert_eq!(
                LogSubsystem::from_str_name(raw),
                Some(expected),
                "subsystem {raw}"
            );
        }
        assert_eq!(LogSubsystem::from_str_name("bogus"), None);
    }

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
        fields.insert(
            "note".to_owned(),
            "line1\n2026-01-01T00:00:00.000Z [ERROR] forged".to_owned(),
        );
        let line = format_log_line(
            "2026-11-28T10:20:44.123Z",
            LogLevel::Info,
            &LogSource::Plugin("pdf".to_owned()),
            "inspect.done",
            &fields,
            Some("hello\r\nworld"),
            &secrets,
        );
        assert!(!line.contains('\n') && !line.contains('\r'));
        assert!(!line.contains("do-not-leak"));
        assert!(line.contains("[INFO ] [PLUGIN:pdf] inspect.done |"));
        assert!(line.contains("password=[REDACTED]"));

        let parsed = parse_log_line_entry(&line);
        assert_eq!(parsed.level, Some(LogLevel::Info));
        assert_eq!(parsed.source_label.as_deref(), Some("PLUGIN:pdf"));
        assert!(!parsed.is_header);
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
        let line = format_log_line(
            "2026-11-28T10:20:44.123Z",
            LogLevel::Warn,
            &LogSource::CoreSubsystem(LogSubsystem::Core),
            "audit.check",
            &BTreeMap::new(),
            Some("projects/Übersicht \x1b[31mRED\x1b[0m \u{009B}31mCSI\u{009B}0m file\u{202E}gpj.exe"),
            &[],
        );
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
