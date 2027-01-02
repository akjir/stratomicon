// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Zero-DOM compact RFC 8259 JSON serializer, streaming single-pass deserializer, and baseline
//! manifest model types for `baseline.json` and `conflicts.json`.
//!
//! Writes compact JSON without building intermediate `serde_json::Value` trees, omits redundant
//! `relative_path` values equal to the map key as well as `None`/empty fields, and reads both
//! compact and legacy pretty-printed schema v1 manifests with full structural validation.

use std::collections::BTreeMap;
use std::fmt::Write as _;

use stratomicon_library::nom_base::model::MAX_BLOCKS_PER_FILE;
use stratomicon_library::{
    decode_base64_strict, encode_base64, encode_hex_lower, NomUtcTimestamp, SHA256_DIGEST_BYTES,
    SHA256_HEX_LEN,
};

use crate::revision::{Revision, CONTENT_REVISION_PREFIX};
use crate::sync::conflict::{ConflictKind, SyncConflictReport};
use crate::sync::error::SyncError;
use crate::sync::remote::{validate_remote_path, RemoteEtag};
use crate::sync::resolution::is_valid_conflict_id;

/// Current JSON schema version written into `baseline.json` and `conflicts.json`.
pub const SYNC_STORE_SCHEMA_VERSION: u64 = 1;

/// Maximum number of prior remote `ETag`s retained per baseline entry for rollback detection.
pub const MAX_PREVIOUS_REMOTE_ETAGS: usize = 16;

/// Maximum persisted baseline manifest size (`8 MiB`).
pub const MAX_SYNC_BASELINE_FILE_BYTES: usize = 8 * 1024 * 1024;

/// Maximum persisted baseline blob size (`50 MiB`).
pub const MAX_SYNC_BASELINE_BLOB_BYTES: usize = 50 * 1024 * 1024;

/// Maximum number of baseline entries stored per vault.
pub const MAX_SYNC_BASELINE_ENTRIES: usize = 50_000;

/// Maximum persisted conflicts manifest size (`4 MiB`).
pub const MAX_SYNC_CONFLICT_FILE_BYTES: usize = 4 * 1024 * 1024;

/// Maximum number of unresolved conflicts retained per vault.
pub const MAX_STORED_SYNC_CONFLICTS: usize = 4_096;

/// Maximum number of affected `<block_id>` entries permitted in one persisted conflict record.
pub const MAX_SYNC_CONFLICT_BLOCK_IDS: usize = MAX_BLOCKS_PER_FILE;

/// Canonical filename target reported in baseline size/count limit errors.
const BASELINE_LIMIT_TARGET: &str = "baseline.json";

/// Canonical filename target reported in conflict size/count limit errors.
const CONFLICTS_LIMIT_TARGET: &str = "conflicts.json";

/// Estimated compact bytes per serialized baseline entry used to pre-size output buffers.
const ESTIMATED_COMPACT_BASELINE_ENTRY_BYTES: usize = 160;

/// Estimated compact bytes per serialized conflict report used to pre-size output buffers.
const ESTIMATED_COMPACT_CONFLICT_ENTRY_BYTES: usize = 384;

/// Maximum nesting depth permitted when skipping unknown JSON values during streaming decode.
const MAX_JSON_SKIP_DEPTH: usize = 32;

/// Last cleanly synchronized baseline record persisted for one tracked vault path.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PersistentBaselineEntry {
    /// Exact byte size of baseline content `B`.
    pub byte_size: u64,
    /// Stable 10-character Base62 `<entity_id>` for Layer-1-valid `.nom` files.
    pub entity_id: Option<String>,
    /// Last synced Entity `<modified_utc>` timestamp for `.nom` files.
    pub entity_modified: Option<NomUtcTimestamp>,
    /// Highest synced Top-Level Block or Entity `<modified_utc>` timestamp for `.nom` files.
    pub max_block_modified: Option<NomUtcTimestamp>,
    /// Bounded ring of previously observed remote strong `ETag`s for backup-rollback detection.
    pub previous_remote_etags: Vec<String>,
    /// Normalized vault-relative forward-slash path.
    pub relative_path: String,
    /// Most recently confirmed strong remote `ETag`.
    pub remote_etag: RemoteEtag,
    /// Optional resolved remote path when a divergent move resolution kept this entry anchored at
    /// `relative_path` because another entity still owned the remote path in `baseline.entries`.
    pub resolved_remote_path: Option<String>,
    /// Canonical `sha256:<64-lowercase-hex>` digest of baseline bytes `B`.
    pub source_digest: Revision,
    /// Remote vault sync generation observed when this baseline entry was confirmed.
    pub sync_generation: u64,
    /// Device UTC timestamp when this baseline entry was confirmed.
    pub synced_at: NomUtcTimestamp,
}

impl PersistentBaselineEntry {
    /// Returns the effective remote vault path tracked by this baseline entry (`resolved_remote_path`
    /// when anchored, otherwise `base_path`).
    #[must_use]
    pub fn effective_remote_path<'a>(&'a self, base_path: &'a str) -> &'a str {
        self.resolved_remote_path.as_deref().unwrap_or(base_path)
    }

    /// Returns `true` when `etag` matches a previously superseded remote `ETag` (rollback signal).
    #[must_use]
    pub fn has_prior_etag(&self, etag: &RemoteEtag) -> bool {
        self.previous_remote_etags
            .iter()
            .any(|previous| previous == etag.as_str())
    }

    /// Preserves prior `ETag` history from `previous_entry` when advancing to a newer `remote_etag`.
    pub fn inherit_prior_etags(&mut self, previous_entry: &Self) {
        let mut history = previous_entry.previous_remote_etags.clone();
        if previous_entry.remote_etag != self.remote_etag
            && !history
                .iter()
                .any(|item| item == previous_entry.remote_etag.as_str())
        {
            history.push(previous_entry.remote_etag.as_str().to_owned());
        }
        history.retain(|item| item != self.remote_etag.as_str());
        if history.len() > MAX_PREVIOUS_REMOTE_ETAGS {
            let drain_count = history.len().saturating_sub(MAX_PREVIOUS_REMOTE_ETAGS);
            history.drain(0..drain_count);
        }
        self.previous_remote_etags = history;
    }
}

/// Complete vault-local baseline manifest persisted in `<state_dir>/sync/baseline.json`.
#[derive(Clone, Debug, Default, Eq, PartialEq)]
pub struct PersistentBaselineState {
    /// Tracked baseline entries keyed by normalized vault-relative path.
    pub entries: BTreeMap<String, PersistentBaselineEntry>,
    /// Highest observed monotonic remote sync generation watermark.
    pub last_sync_generation: u64,
    /// Device UTC timestamp of the most recently persisted synchronization cycle.
    pub last_synced_at: Option<NomUtcTimestamp>,
}

impl PersistentBaselineState {
    /// Finds a baseline entry whose `.nom` `<entity_id>` equals `entity_id`.
    #[must_use]
    pub fn find_by_entity_id(&self, entity_id: &str) -> Option<&PersistentBaselineEntry> {
        self.entries
            .values()
            .find(|entry| entry.entity_id.as_deref() == Some(entity_id))
    }

    /// Advances `last_sync_generation` monotonically when `observed` exceeds the recorded value.
    pub fn record_sync_generation(&mut self, observed: u64) {
        if observed > self.last_sync_generation {
            self.last_sync_generation = observed;
        }
    }
}

/// Streaming RFC 8259 JSON parser borrowing directly from UTF-8 source bytes without a DOM tree.
struct JsonCursor<'a> {
    bytes: &'a [u8],
    input: &'a str,
    position: usize,
}

impl<'a> JsonCursor<'a> {
    /// Creates a new JSON cursor positioned at byte offset `0`.
    const fn new(input: &'a str) -> Self {
        Self {
            bytes: input.as_bytes(),
            input,
            position: 0,
        }
    }

    /// Ensures only RFC 8259 whitespace remains after the parsed root JSON value.
    fn ensure_eof(&mut self, context: &str) -> Result<(), SyncError> {
        self.skip_whitespace();
        if self.position < self.bytes.len() {
            return Err(store_error(format!(
                "{context} contains trailing characters after root JSON value."
            )));
        }
        Ok(())
    }

    /// Consumes `expected` after skipping leading whitespace, or returns [`SyncError::InvalidStoreData`].
    fn expect_byte(&mut self, expected: u8, context: &str) -> Result<(), SyncError> {
        self.skip_whitespace();
        if self.bytes.get(self.position) == Some(&expected) {
            self.position += 1;
            return Ok(());
        }
        Err(store_error(format!(
            "{context}: expected '{}'.",
            char::from(expected)
        )))
    }

    /// Parses a JSON boolean literal (`true` or `false`).
    fn parse_bool(&mut self, context: &str) -> Result<bool, SyncError> {
        self.skip_whitespace();
        if self.consume_literal(b"true") {
            Ok(true)
        } else if self.consume_literal(b"false") {
            Ok(false)
        } else {
            Err(store_error(format!("{context}: expected JSON boolean.")))
        }
    }

    /// Parses a signed 64-bit JSON integer without fractional or exponent parts.
    fn parse_i64(&mut self, context: &str) -> Result<i64, SyncError> {
        let token = self.scan_integer_token(true, context)?;
        token
            .parse::<i64>()
            .map_err(|_| store_error(format!("{context}: integer out of i64 range.")))
    }

    /// Consumes a JSON `null` literal.
    fn parse_null(&mut self, context: &str) -> Result<(), SyncError> {
        self.skip_whitespace();
        if self.consume_literal(b"null") {
            Ok(())
        } else {
            Err(store_error(format!("{context}: expected JSON null.")))
        }
    }

    /// Parses an optional JSON string (`null` -> `None`, `"..."` -> `Some(String)`).
    fn parse_optional_string(&mut self, context: &str) -> Result<Option<String>, SyncError> {
        self.skip_whitespace();
        if self.peek() == Some(b'n') {
            self.parse_null(context)?;
            return Ok(None);
        }
        self.parse_string(context).map(Some)
    }

    /// Parses an optional JSON UTC timestamp accepting `null`, ISO-8601 strings, or `i64` epoch seconds.
    fn parse_optional_timestamp(
        &mut self,
        context: &str,
    ) -> Result<Option<NomUtcTimestamp>, SyncError> {
        self.skip_whitespace();
        match self.peek() {
            Some(b'n') => {
                self.parse_null(context)?;
                Ok(None)
            }
            Some(b'"') => {
                let raw = self.parse_string(context)?;
                let parsed = NomUtcTimestamp::parse_strict(&raw).ok_or_else(|| {
                    store_error(format!("Invalid UTC timestamp '{raw}' in sync store."))
                })?;
                Ok(Some(parsed))
            }
            Some(b'-' | b'0'..=b'9') => {
                let seconds = self.parse_i64(context)?;
                let parsed = NomUtcTimestamp::from_utc_seconds(seconds).ok_or_else(|| {
                    store_error(format!(
                        "Invalid UTC epoch timestamp {seconds} in sync store."
                    ))
                })?;
                Ok(Some(parsed))
            }
            _ => Err(store_error(format!(
                "{context}: expected UTC timestamp string, integer, or null."
            ))),
        }
    }

    /// Parses an RFC 8259 JSON string, borrowing cleanly with zero escape overhead on plain text.
    fn parse_string(&mut self, context: &str) -> Result<String, SyncError> {
        self.expect_byte(b'"', context)?;
        let start = self.position;
        let mut cursor = start;
        while let Some(&byte) = self.bytes.get(cursor) {
            if byte == b'"' {
                let plain = self.input.get(start..cursor).ok_or_else(|| {
                    store_error(format!("{context}: invalid UTF-8 string slice."))
                })?;
                self.position = cursor + 1;
                return Ok(plain.to_owned());
            }
            if byte == b'\\' {
                break;
            }
            if byte < 0x20 {
                return Err(store_error(format!(
                    "{context}: unescaped control byte in JSON string."
                )));
            }
            cursor += 1;
        }
        let prefix = self
            .input
            .get(start..cursor)
            .ok_or_else(|| store_error(format!("{context}: invalid UTF-8 string slice.")))?;
        let mut decoded = String::with_capacity(prefix.len().saturating_add(16));
        decoded.push_str(prefix);
        self.position = cursor;

        while let Some(&byte) = self.bytes.get(self.position) {
            if byte == b'"' {
                self.position += 1;
                return Ok(decoded);
            }
            if byte == b'\\' {
                self.position += 1;
                self.decode_escape_into(&mut decoded, context)?;
                continue;
            }
            if byte < 0x20 {
                return Err(store_error(format!(
                    "{context}: unescaped control byte in JSON string."
                )));
            }
            let chunk_start = self.position;
            while let Some(&next) = self.bytes.get(self.position) {
                if next == b'"' || next == b'\\' || next < 0x20 {
                    break;
                }
                self.position += 1;
            }
            let chunk = self
                .input
                .get(chunk_start..self.position)
                .ok_or_else(|| store_error(format!("{context}: invalid UTF-8 string slice.")))?;
            decoded.push_str(chunk);
        }
        Err(store_error(format!("{context}: unterminated JSON string.")))
    }

    /// Parses an unsigned 64-bit JSON integer without sign, fraction, or exponent.
    fn parse_u64(&mut self, context: &str) -> Result<u64, SyncError> {
        let token = self.scan_integer_token(false, context)?;
        token
            .parse::<u64>()
            .map_err(|_| store_error(format!("{context}: integer out of u64 range.")))
    }

    /// Peeks the next byte at `self.position` without advancing.
    fn peek(&self) -> Option<u8> {
        self.bytes.get(self.position).copied()
    }

    /// Advances past RFC 8259 whitespace (` `, `\t`, `\r`, `\n`).
    fn skip_whitespace(&mut self) {
        while let Some(&byte) = self.bytes.get(self.position) {
            if matches!(byte, b' ' | b'\t' | b'\r' | b'\n') {
                self.position += 1;
            } else {
                break;
            }
        }
    }

    /// Skips any valid JSON value with bounded nesting depth.
    fn skip_value(&mut self, depth: usize, context: &str) -> Result<(), SyncError> {
        if depth > MAX_JSON_SKIP_DEPTH {
            return Err(store_error(format!(
                "{context}: JSON nesting exceeds maximum skip depth."
            )));
        }
        self.skip_whitespace();
        match self.peek() {
            Some(b'"') => {
                let _ = self.parse_string(context)?;
                Ok(())
            }
            Some(b'{') => {
                self.position += 1;
                self.skip_whitespace();
                if self.peek() == Some(b'}') {
                    self.position += 1;
                    return Ok(());
                }
                loop {
                    let _ = self.parse_string(context)?;
                    self.expect_byte(b':', context)?;
                    self.skip_value(depth + 1, context)?;
                    self.skip_whitespace();
                    match self.peek() {
                        Some(b',') => {
                            self.position += 1;
                        }
                        Some(b'}') => {
                            self.position += 1;
                            return Ok(());
                        }
                        _ => return Err(store_error(format!("{context}: malformed JSON object."))),
                    }
                }
            }
            Some(b'[') => {
                self.position += 1;
                self.skip_whitespace();
                if self.peek() == Some(b']') {
                    self.position += 1;
                    return Ok(());
                }
                loop {
                    self.skip_value(depth + 1, context)?;
                    self.skip_whitespace();
                    match self.peek() {
                        Some(b',') => {
                            self.position += 1;
                        }
                        Some(b']') => {
                            self.position += 1;
                            return Ok(());
                        }
                        _ => return Err(store_error(format!("{context}: malformed JSON array."))),
                    }
                }
            }
            Some(b't' | b'f') => {
                let _ = self.parse_bool(context)?;
                Ok(())
            }
            Some(b'n') => self.parse_null(context),
            Some(b'-' | b'0'..=b'9') => self.skip_number(context),
            _ => Err(store_error(format!("{context}: unexpected JSON value."))),
        }
    }

    /// Consumes `literal` if it matches at `self.position`.
    fn consume_literal(&mut self, literal: &[u8]) -> bool {
        if self
            .bytes
            .get(self.position..self.position.saturating_add(literal.len()))
            == Some(literal)
        {
            self.position += literal.len();
            true
        } else {
            false
        }
    }

    /// Decodes one JSON escape sequence starting immediately after `\` into `output`.
    fn decode_escape_into(&mut self, output: &mut String, context: &str) -> Result<(), SyncError> {
        let Some(&escaped) = self.bytes.get(self.position) else {
            return Err(store_error(format!("{context}: truncated JSON escape.")));
        };
        self.position += 1;
        match escaped {
            b'"' => output.push('"'),
            b'\\' => output.push('\\'),
            b'/' => output.push('/'),
            b'b' => output.push('\u{0008}'),
            b'f' => output.push('\u{000C}'),
            b'n' => output.push('\n'),
            b'r' => output.push('\r'),
            b't' => output.push('\t'),
            b'u' => {
                let unit = self.parse_hex_u16(context)?;
                if (0xD800..=0xDBFF).contains(&unit) {
                    if !self.consume_literal(b"\\u") {
                        return Err(store_error(format!(
                            "{context}: unpaired UTF-16 high surrogate."
                        )));
                    }
                    let low = self.parse_hex_u16(context)?;
                    if !(0xDC00..=0xDFFF).contains(&low) {
                        return Err(store_error(format!(
                            "{context}: invalid UTF-16 low surrogate."
                        )));
                    }
                    let codepoint =
                        0x10000 + ((u32::from(unit) - 0xD800) << 10) + (u32::from(low) - 0xDC00);
                    let scalar = char::from_u32(codepoint).ok_or_else(|| {
                        store_error(format!("{context}: invalid Unicode scalar."))
                    })?;
                    output.push(scalar);
                } else if (0xDC00..=0xDFFF).contains(&unit) {
                    return Err(store_error(format!(
                        "{context}: unexpected UTF-16 low surrogate."
                    )));
                } else {
                    let scalar = char::from_u32(u32::from(unit)).ok_or_else(|| {
                        store_error(format!("{context}: invalid Unicode scalar."))
                    })?;
                    output.push(scalar);
                }
            }
            _ => {
                return Err(store_error(format!(
                    "{context}: unsupported JSON escape sequence."
                )));
            }
        }
        Ok(())
    }

    /// Parses 4 ASCII hexadecimal digits into a `u16` code unit.
    fn parse_hex_u16(&mut self, context: &str) -> Result<u16, SyncError> {
        let mut value: u16 = 0;
        for _ in 0..4 {
            let Some(&byte) = self.bytes.get(self.position) else {
                return Err(store_error(format!(
                    "{context}: truncated \\uXXXX hex escape."
                )));
            };
            let nibble = decode_hex_nibble(byte)
                .ok_or_else(|| store_error(format!("{context}: invalid \\uXXXX hex digit.")))?;
            value = (value << 4) | u16::from(nibble);
            self.position += 1;
        }
        Ok(value)
    }

    /// Scans an RFC 8259 integer token (`-? (0 | [1-9][0-9]*)`).
    fn scan_integer_token(
        &mut self,
        allow_negative: bool,
        context: &str,
    ) -> Result<&'a str, SyncError> {
        self.skip_whitespace();
        let start = self.position;
        if self.peek() == Some(b'-') {
            if !allow_negative {
                return Err(store_error(format!(
                    "{context}: expected non-negative JSON integer."
                )));
            }
            self.position += 1;
        }
        let digit_start = self.position;
        match self.peek() {
            Some(b'0') => {
                self.position += 1;
                if self.peek().is_some_and(|byte| byte.is_ascii_digit()) {
                    return Err(store_error(format!(
                        "{context}: leading zeroes are invalid in JSON numbers."
                    )));
                }
            }
            Some(b'1'..=b'9') => {
                self.position += 1;
                while self.peek().is_some_and(|byte| byte.is_ascii_digit()) {
                    self.position += 1;
                }
            }
            _ => return Err(store_error(format!("{context}: expected JSON integer."))),
        }
        if self.position == digit_start {
            return Err(store_error(format!("{context}: expected JSON integer.")));
        }
        if matches!(self.peek(), Some(b'.' | b'e' | b'E')) {
            return Err(store_error(format!(
                "{context}: fractional or exponent number where integer expected."
            )));
        }
        self.input
            .get(start..self.position)
            .ok_or_else(|| store_error(format!("{context}: invalid integer slice.")))
    }

    /// Skips any valid RFC 8259 JSON number token.
    fn skip_number(&mut self, context: &str) -> Result<(), SyncError> {
        if self.peek() == Some(b'-') {
            self.position += 1;
        }
        match self.peek() {
            Some(b'0') => {
                self.position += 1;
                if self.peek().is_some_and(|byte| byte.is_ascii_digit()) {
                    return Err(store_error(format!(
                        "{context}: leading zeroes are invalid in JSON numbers."
                    )));
                }
            }
            Some(b'1'..=b'9') => {
                self.position += 1;
                while self.peek().is_some_and(|byte| byte.is_ascii_digit()) {
                    self.position += 1;
                }
            }
            _ => return Err(store_error(format!("{context}: malformed JSON number."))),
        }
        if self.peek() == Some(b'.') {
            self.position += 1;
            let frac_start = self.position;
            while self.peek().is_some_and(|byte| byte.is_ascii_digit()) {
                self.position += 1;
            }
            if self.position == frac_start {
                return Err(store_error(format!(
                    "{context}: missing fractional digits in JSON number."
                )));
            }
        }
        if matches!(self.peek(), Some(b'e' | b'E')) {
            self.position += 1;
            if matches!(self.peek(), Some(b'+' | b'-')) {
                self.position += 1;
            }
            let exp_start = self.position;
            while self.peek().is_some_and(|byte| byte.is_ascii_digit()) {
                self.position += 1;
            }
            if self.position == exp_start {
                return Err(store_error(format!(
                    "{context}: missing exponent digits in JSON number."
                )));
            }
        }
        Ok(())
    }
}

/// Decoded `max_block_modified` representation supporting compact `true` (`== entity_modified`).
enum DecodedMaxBlockTimestamp {
    Explicit(NomUtcTimestamp),
    SameAsEntity,
}

/// Intermediate baseline entry decoded before resolving omitted defaults against root state.
struct PendingBaselineEntry {
    byte_size: u64,
    entity_id: Option<String>,
    entity_modified: Option<NomUtcTimestamp>,
    max_block_modified: Option<NomUtcTimestamp>,
    previous_remote_etags: Vec<String>,
    relative_path: String,
    remote_etag: RemoteEtag,
    resolved_remote_path: Option<String>,
    source_digest: Revision,
    sync_generation: Option<u64>,
    synced_at: Option<NomUtcTimestamp>,
    used_compact_keys: bool,
}

/// Deserializes and validates [`PersistentBaselineState`] directly from UTF-8 `baseline.json` bytes
/// without constructing an intermediate `serde_json::Value` DOM tree.
///
/// Accepts both compact schema v1 manifests (short keys, base64 SHA-256 digests, omitted redundant
/// `relative_path`, epoch timestamps) and legacy pretty-printed schema v1 manifests.
pub(super) fn deserialize_baseline_state(
    bytes: &[u8],
) -> Result<PersistentBaselineState, SyncError> {
    let source = std::str::from_utf8(bytes)
        .map_err(|error| store_error(format!("baseline.json parse failed: {error}")))?;
    let mut cursor = JsonCursor::new(source);
    cursor.expect_byte(b'{', "baseline.json root must be a JSON object")?;
    cursor.skip_whitespace();

    let mut schema_version: Option<u64> = None;
    let mut last_sync_generation: u64 = 0;
    let mut last_synced_at: Option<NomUtcTimestamp> = None;
    let mut pending_entries: Option<Vec<PendingBaselineEntry>> = None;

    if cursor.peek() != Some(b'}') {
        loop {
            let key = cursor.parse_string("baseline.json root key")?;
            cursor.expect_byte(b':', "baseline.json root colon")?;
            match key.as_str() {
                "schema_version" => {
                    schema_version = Some(cursor.parse_u64("baseline.json schema_version")?);
                }
                "last_sync_generation" => {
                    last_sync_generation =
                        cursor.parse_u64("baseline.json last_sync_generation")?;
                }
                "last_synced_at" => {
                    last_synced_at =
                        cursor.parse_optional_timestamp("baseline.json last_synced_at")?;
                }
                "entries" => {
                    pending_entries = Some(parse_baseline_entries_map(&mut cursor)?);
                }
                _ => {
                    cursor.skip_value(0, "baseline.json unknown root field")?;
                }
            }
            cursor.skip_whitespace();
            match cursor.peek() {
                Some(b',') => {
                    cursor.position += 1;
                }
                Some(b'}') => break,
                _ => {
                    return Err(store_error(
                        "baseline.json parse failed: expected ',' or '}' in root object.",
                    ));
                }
            }
        }
    }
    cursor.expect_byte(b'}', "baseline.json root closing brace")?;
    cursor.ensure_eof("baseline.json")?;

    let version = schema_version
        .ok_or_else(|| store_error("baseline.json missing schema_version.".to_owned()))?;
    if version != SYNC_STORE_SCHEMA_VERSION {
        return Err(store_error(format!(
            "Unsupported baseline.json schema_version {version}."
        )));
    }
    let pending = pending_entries
        .ok_or_else(|| store_error("baseline.json entries must be a JSON object.".to_owned()))?;

    let mut entries = BTreeMap::new();
    for item in pending {
        let synced_at = item.synced_at.or(last_synced_at).ok_or_else(|| {
            store_error(format!(
                "Baseline entry '{}' missing synced_at.",
                item.relative_path
            ))
        })?;
        let sync_generation = item.sync_generation.unwrap_or(if item.used_compact_keys {
            last_sync_generation
        } else {
            0
        });
        entries.insert(
            item.relative_path.clone(),
            PersistentBaselineEntry {
                byte_size: item.byte_size,
                entity_id: item.entity_id,
                entity_modified: item.entity_modified,
                max_block_modified: item.max_block_modified,
                previous_remote_etags: item.previous_remote_etags,
                relative_path: item.relative_path,
                remote_etag: item.remote_etag,
                resolved_remote_path: item.resolved_remote_path,
                source_digest: item.source_digest,
                sync_generation,
                synced_at,
            },
        );
    }

    Ok(PersistentBaselineState {
        entries,
        last_sync_generation,
        last_synced_at,
    })
}

/// Deserializes and validates `conflicts.json` directly from UTF-8 bytes without a DOM tree.
pub(super) fn deserialize_conflicts_map(
    bytes: &[u8],
) -> Result<BTreeMap<String, SyncConflictReport>, SyncError> {
    let source = std::str::from_utf8(bytes)
        .map_err(|error| store_error(format!("conflicts.json parse failed: {error}")))?;
    let mut cursor = JsonCursor::new(source);
    cursor.expect_byte(b'{', "conflicts.json root must be a JSON object")?;
    cursor.skip_whitespace();

    let mut schema_version: Option<u64> = None;
    let mut reports: Option<BTreeMap<String, SyncConflictReport>> = None;

    if cursor.peek() != Some(b'}') {
        loop {
            let key = cursor.parse_string("conflicts.json root key")?;
            cursor.expect_byte(b':', "conflicts.json root colon")?;
            match key.as_str() {
                "schema_version" => {
                    schema_version = Some(cursor.parse_u64("conflicts.json schema_version")?);
                }
                "conflicts" => {
                    reports = Some(parse_conflicts_array(&mut cursor)?);
                }
                _ => {
                    cursor.skip_value(0, "conflicts.json unknown root field")?;
                }
            }
            cursor.skip_whitespace();
            match cursor.peek() {
                Some(b',') => {
                    cursor.position += 1;
                }
                Some(b'}') => break,
                _ => {
                    return Err(store_error(
                        "conflicts.json parse failed: expected ',' or '}' in root object.",
                    ));
                }
            }
        }
    }
    cursor.expect_byte(b'}', "conflicts.json root closing brace")?;
    cursor.ensure_eof("conflicts.json")?;

    let version = schema_version
        .ok_or_else(|| store_error("conflicts.json missing schema_version.".to_owned()))?;
    if version != SYNC_STORE_SCHEMA_VERSION {
        return Err(store_error(format!(
            "Unsupported conflicts.json schema_version {version}."
        )));
    }
    reports
        .ok_or_else(|| store_error("conflicts.json conflicts field must be an array.".to_owned()))
}

/// Serializes [`PersistentBaselineState`] directly into compact schema v1 JSON under
/// [`MAX_SYNC_BASELINE_FILE_BYTES`] with zero intermediate `serde_json::Value` DOM allocations.
pub(super) fn serialize_baseline_state(
    state: &PersistentBaselineState,
) -> Result<String, SyncError> {
    if state.entries.len() > MAX_SYNC_BASELINE_ENTRIES {
        return Err(SyncError::StoreLimitExceeded {
            limit: MAX_SYNC_BASELINE_ENTRIES,
            target: BASELINE_LIMIT_TARGET.to_owned(),
        });
    }

    let initial_capacity = state
        .entries
        .len()
        .saturating_mul(ESTIMATED_COMPACT_BASELINE_ENTRY_BYTES)
        .saturating_add(128)
        .min(MAX_SYNC_BASELINE_FILE_BYTES);
    let mut output = String::with_capacity(initial_capacity);
    output.push_str("{\"schema_version\":");
    let _ = write!(output, "{SYNC_STORE_SCHEMA_VERSION}");
    output.push_str(",\"last_sync_generation\":");
    let _ = write!(output, "{}", state.last_sync_generation);
    if let Some(last_synced) = state.last_synced_at {
        output.push_str(",\"last_synced_at\":");
        write_json_string(&mut output, &last_synced.to_string());
    }
    output.push_str(",\"entries\":{");

    for (index, (path_key, entry)) in state.entries.iter().enumerate() {
        if index > 0 {
            output.push(',');
        }
        write_json_string(&mut output, path_key);
        output.push_str(":{\"b\":");
        let _ = write!(output, "{}", entry.byte_size);
        output.push_str(",\"e\":");
        write_json_string(&mut output, entry.remote_etag.as_str());
        output.push_str(",\"d\":");
        if let Some(compact_digest) = encode_digest_base64(&entry.source_digest) {
            write_json_string(&mut output, &compact_digest);
        } else {
            write_json_string(&mut output, entry.source_digest.as_str());
        }
        if state.last_synced_at != Some(entry.synced_at) {
            output.push_str(",\"t\":");
            let _ = write!(output, "{}", entry.synced_at.to_utc_seconds());
        }
        if entry.sync_generation != state.last_sync_generation {
            output.push_str(",\"g\":");
            let _ = write!(output, "{}", entry.sync_generation);
        }
        if entry.relative_path != *path_key {
            output.push_str(",\"relative_path\":");
            write_json_string(&mut output, &entry.relative_path);
        }
        if let Some(entity_id) = entry.entity_id.as_deref() {
            output.push_str(",\"i\":");
            write_json_string(&mut output, entity_id);
        }
        if let Some(entity_modified) = entry.entity_modified {
            output.push_str(",\"m\":");
            let _ = write!(output, "{}", entity_modified.to_utc_seconds());
        }
        if let Some(max_block_modified) = entry.max_block_modified {
            if entry.entity_modified == Some(max_block_modified) {
                output.push_str(",\"x\":true");
            } else {
                output.push_str(",\"x\":");
                let _ = write!(output, "{}", max_block_modified.to_utc_seconds());
            }
        }
        if !entry.previous_remote_etags.is_empty() {
            output.push_str(",\"p\":[");
            for (etag_index, prior) in entry
                .previous_remote_etags
                .iter()
                .take(MAX_PREVIOUS_REMOTE_ETAGS)
                .enumerate()
            {
                if etag_index > 0 {
                    output.push(',');
                }
                write_json_string(&mut output, prior);
            }
            output.push(']');
        }
        if let Some(resolved_remote_path) = entry.resolved_remote_path.as_deref() {
            output.push_str(",\"r\":");
            write_json_string(&mut output, resolved_remote_path);
        }
        output.push('}');
        if output.len() > MAX_SYNC_BASELINE_FILE_BYTES {
            return Err(SyncError::StoreLimitExceeded {
                limit: MAX_SYNC_BASELINE_FILE_BYTES,
                target: BASELINE_LIMIT_TARGET.to_owned(),
            });
        }
    }

    output.push_str("}}");
    if output.len() > MAX_SYNC_BASELINE_FILE_BYTES {
        return Err(SyncError::StoreLimitExceeded {
            limit: MAX_SYNC_BASELINE_FILE_BYTES,
            target: BASELINE_LIMIT_TARGET.to_owned(),
        });
    }
    Ok(output)
}

/// Serializes the unresolved conflict map directly into compact schema v1 JSON under
/// [`MAX_SYNC_CONFLICT_FILE_BYTES`], omitting `None` fields and empty `block_ids` arrays.
pub(super) fn serialize_conflicts_map(
    conflicts: &BTreeMap<String, SyncConflictReport>,
) -> Result<String, SyncError> {
    if conflicts.len() > MAX_STORED_SYNC_CONFLICTS {
        return Err(SyncError::StoreLimitExceeded {
            limit: MAX_STORED_SYNC_CONFLICTS,
            target: CONFLICTS_LIMIT_TARGET.to_owned(),
        });
    }

    let initial_capacity = conflicts
        .len()
        .saturating_mul(ESTIMATED_COMPACT_CONFLICT_ENTRY_BYTES)
        .saturating_add(64)
        .min(MAX_SYNC_CONFLICT_FILE_BYTES);
    let mut output = String::with_capacity(initial_capacity);
    output.push_str("{\"schema_version\":");
    let _ = write!(output, "{SYNC_STORE_SCHEMA_VERSION}");
    output.push_str(",\"conflicts\":[");

    for (index, report) in conflicts.values().enumerate() {
        if index > 0 {
            output.push(',');
        }
        write_conflict_report(&mut output, report);
        if output.len() > MAX_SYNC_CONFLICT_FILE_BYTES {
            return Err(SyncError::StoreLimitExceeded {
                limit: MAX_SYNC_CONFLICT_FILE_BYTES,
                target: CONFLICTS_LIMIT_TARGET.to_owned(),
            });
        }
    }

    output.push_str("]}");
    if output.len() > MAX_SYNC_CONFLICT_FILE_BYTES {
        return Err(SyncError::StoreLimitExceeded {
            limit: MAX_SYNC_CONFLICT_FILE_BYTES,
            target: CONFLICTS_LIMIT_TARGET.to_owned(),
        });
    }
    Ok(output)
}

/// Parses a canonical `sha256:<64-hex>` or compact 44-char base64 SHA-256 digest into [`Revision`].
fn decode_digest_revision(raw: &str) -> Option<Revision> {
    if raw.starts_with(CONTENT_REVISION_PREFIX) {
        return Revision::parse(raw).ok();
    }
    let decoded = decode_base64_strict(raw, SHA256_DIGEST_BYTES).ok()?;
    if decoded.len() != SHA256_DIGEST_BYTES {
        return None;
    }
    let mut canonical = String::with_capacity(CONTENT_REVISION_PREFIX.len() + SHA256_HEX_LEN);
    canonical.push_str(CONTENT_REVISION_PREFIX);
    canonical.push_str(&encode_hex_lower(&decoded));
    Revision::parse(&canonical).ok()
}

/// Decodes a single ASCII hex digit into `0..=15`.
const fn decode_hex_nibble(byte: u8) -> Option<u8> {
    match byte {
        b'0'..=b'9' => Some(byte - b'0'),
        b'a'..=b'f' => Some(byte - b'a' + 10),
        b'A'..=b'F' => Some(byte - b'A' + 10),
        _ => None,
    }
}

/// Encodes a canonical `sha256:<64-hex>` [`Revision`] as compact 44-character RFC 4648 base64.
fn encode_digest_base64(revision: &Revision) -> Option<String> {
    let hex = revision.as_str().strip_prefix(CONTENT_REVISION_PREFIX)?;
    let hex_bytes = hex.as_bytes();
    if hex_bytes.len() != SHA256_HEX_LEN {
        return None;
    }
    let mut digest = [0_u8; SHA256_DIGEST_BYTES];
    for (slot_index, slot) in digest.iter_mut().enumerate() {
        let high = decode_hex_nibble(hex_bytes[slot_index * 2])?;
        let low = decode_hex_nibble(hex_bytes[slot_index * 2 + 1])?;
        *slot = (high << 4) | low;
    }
    Some(encode_base64(&digest))
}

/// Parses the `"entries"` object of `baseline.json` enforcing [`MAX_SYNC_BASELINE_ENTRIES`].
fn parse_baseline_entries_map(
    cursor: &mut JsonCursor<'_>,
) -> Result<Vec<PendingBaselineEntry>, SyncError> {
    cursor.expect_byte(b'{', "baseline.json entries must be a JSON object")?;
    cursor.skip_whitespace();
    let mut pending = Vec::new();
    if cursor.peek() == Some(b'}') {
        cursor.position += 1;
        return Ok(pending);
    }
    loop {
        if pending.len() >= MAX_SYNC_BASELINE_ENTRIES {
            return Err(SyncError::StoreLimitExceeded {
                limit: MAX_SYNC_BASELINE_ENTRIES,
                target: BASELINE_LIMIT_TARGET.to_owned(),
            });
        }
        let key = cursor.parse_string("baseline.json entry key")?;
        cursor.expect_byte(b':', "baseline.json entry colon")?;
        pending.push(parse_baseline_entry(cursor, &key)?);
        cursor.skip_whitespace();
        match cursor.peek() {
            Some(b',') => {
                cursor.position += 1;
            }
            Some(b'}') => {
                cursor.position += 1;
                return Ok(pending);
            }
            _ => {
                return Err(store_error(
                    "baseline.json parse failed: expected ',' or '}' in entries object.",
                ));
            }
        }
    }
}

/// Parses one [`PendingBaselineEntry`] object accepting both compact and legacy schema v1 field names.
fn parse_baseline_entry(
    cursor: &mut JsonCursor<'_>,
    key: &str,
) -> Result<PendingBaselineEntry, SyncError> {
    cursor.expect_byte(
        b'{',
        &format!("Baseline entry '{key}' must be a JSON object"),
    )?;
    cursor.skip_whitespace();

    let mut byte_size: Option<u64> = None;
    let mut entity_id: Option<String> = None;
    let mut entity_modified: Option<NomUtcTimestamp> = None;
    let mut max_block_raw: Option<DecodedMaxBlockTimestamp> = None;
    let mut previous_remote_etags: Vec<String> = Vec::new();
    let mut explicit_relative_path: Option<String> = None;
    let mut remote_etag_raw: Option<String> = None;
    let mut resolved_remote_path: Option<String> = None;
    let mut source_digest_raw: Option<String> = None;
    let mut sync_generation: Option<u64> = None;
    let mut synced_at: Option<NomUtcTimestamp> = None;
    let mut used_compact_keys = false;

    if cursor.peek() != Some(b'}') {
        loop {
            let field = cursor.parse_string("baseline entry field name")?;
            cursor.expect_byte(b':', "baseline entry colon")?;
            match field.as_str() {
                "b" => {
                    used_compact_keys = true;
                    byte_size = Some(cursor.parse_u64("baseline entry byte_size")?);
                }
                "byte_size" => {
                    byte_size = Some(cursor.parse_u64("baseline entry byte_size")?);
                }
                "d" | "source_digest" => {
                    source_digest_raw = Some(cursor.parse_string("baseline entry source_digest")?);
                }
                "e" | "remote_etag" => {
                    remote_etag_raw = Some(cursor.parse_string("baseline entry remote_etag")?);
                }
                "g" | "sync_generation" => {
                    sync_generation = Some(cursor.parse_u64("baseline entry sync_generation")?);
                }
                "i" | "entity_id" => {
                    entity_id = cursor.parse_optional_string("baseline entry entity_id")?;
                }
                "m" | "entity_modified" => {
                    entity_modified =
                        cursor.parse_optional_timestamp("baseline entry entity_modified")?;
                }
                "p" | "previous_remote_etags" => {
                    previous_remote_etags = parse_prior_etags_array(cursor, key)?;
                }
                "r" | "resolved_remote_path" => {
                    if let Some(raw_path) =
                        cursor.parse_optional_string("baseline entry resolved_remote_path")?
                    {
                        let validated = validate_remote_path(&raw_path).map_err(|_| {
                            store_error(
                                "Sync store field 'resolved_remote_path' contains an invalid relative path."
                                    .to_owned(),
                            )
                        })?;
                        resolved_remote_path = Some(validated);
                    } else {
                        resolved_remote_path = None;
                    }
                }
                "relative_path" => {
                    explicit_relative_path =
                        Some(cursor.parse_string("baseline entry relative_path")?);
                }
                "t" | "synced_at" => {
                    synced_at = cursor.parse_optional_timestamp("baseline entry synced_at")?;
                }
                "x" | "max_block_modified" => {
                    cursor.skip_whitespace();
                    max_block_raw = if cursor.peek() == Some(b't') {
                        let flag = cursor.parse_bool("baseline entry max_block_modified")?;
                        if !flag {
                            return Err(store_error(format!(
                                "Baseline entry '{key}' has invalid boolean max_block_modified."
                            )));
                        }
                        Some(DecodedMaxBlockTimestamp::SameAsEntity)
                    } else {
                        cursor
                            .parse_optional_timestamp("baseline entry max_block_modified")?
                            .map(DecodedMaxBlockTimestamp::Explicit)
                    };
                }
                _ => {
                    cursor.skip_value(0, "baseline entry unknown field")?;
                }
            }
            cursor.skip_whitespace();
            match cursor.peek() {
                Some(b',') => {
                    cursor.position += 1;
                }
                Some(b'}') => break,
                _ => {
                    return Err(store_error(format!(
                        "Baseline entry '{key}' malformed JSON object."
                    )));
                }
            }
        }
    }
    cursor.expect_byte(b'}', "baseline entry closing brace")?;

    let byte_size = byte_size
        .ok_or_else(|| store_error(format!("Baseline entry '{key}' missing byte_size.")))?;
    let relative_path_raw = explicit_relative_path.as_deref().unwrap_or(key);
    let relative_path = validate_remote_path(relative_path_raw)
        .map_err(|_| store_error(format!("Baseline entry '{key}' has invalid relative_path.")))?;
    if key != relative_path {
        return Err(store_error(format!(
            "Baseline entry key '{key}' does not match relative_path '{relative_path}'."
        )));
    }
    let remote_etag_text = remote_etag_raw
        .ok_or_else(|| store_error(format!("Baseline entry '{key}' missing remote_etag.")))?;
    let remote_etag = RemoteEtag::new(&remote_etag_text)
        .ok_or_else(|| store_error(format!("Baseline entry '{key}' has invalid remote_etag.")))?;
    let source_digest_text = source_digest_raw
        .ok_or_else(|| store_error(format!("Baseline entry '{key}' missing source_digest.")))?;
    let source_digest = decode_digest_revision(&source_digest_text)
        .ok_or_else(|| store_error(format!("Baseline entry '{key}' has invalid source_digest.")))?;
    let max_block_modified = match max_block_raw {
        None => None,
        Some(DecodedMaxBlockTimestamp::Explicit(timestamp)) => Some(timestamp),
        Some(DecodedMaxBlockTimestamp::SameAsEntity) => Some(entity_modified.ok_or_else(|| {
            store_error(format!(
                "Baseline entry '{key}' sets compact max_block_modified without entity_modified."
            ))
        })?),
    };

    Ok(PendingBaselineEntry {
        byte_size,
        entity_id,
        entity_modified,
        max_block_modified,
        previous_remote_etags,
        relative_path,
        remote_etag,
        resolved_remote_path,
        source_digest,
        sync_generation,
        synced_at,
        used_compact_keys,
    })
}

/// Parses the `"conflicts"` array of `conflicts.json` enforcing [`MAX_STORED_SYNC_CONFLICTS`].
fn parse_conflicts_array(
    cursor: &mut JsonCursor<'_>,
) -> Result<BTreeMap<String, SyncConflictReport>, SyncError> {
    cursor.expect_byte(b'[', "conflicts.json conflicts field must be an array")?;
    cursor.skip_whitespace();
    let mut map = BTreeMap::new();
    let mut count: usize = 0;
    if cursor.peek() == Some(b']') {
        cursor.position += 1;
        return Ok(map);
    }
    loop {
        if count >= MAX_STORED_SYNC_CONFLICTS {
            return Err(SyncError::StoreLimitExceeded {
                limit: MAX_STORED_SYNC_CONFLICTS,
                target: CONFLICTS_LIMIT_TARGET.to_owned(),
            });
        }
        let report = parse_conflict_report(cursor)?;
        map.insert(report.conflict_id.clone(), report);
        count += 1;
        cursor.skip_whitespace();
        match cursor.peek() {
            Some(b',') => {
                cursor.position += 1;
            }
            Some(b']') => {
                cursor.position += 1;
                return Ok(map);
            }
            _ => {
                return Err(store_error(
                    "conflicts.json parse failed: expected ',' or ']' in conflicts array.",
                ));
            }
        }
    }
}

/// Parses one [`SyncConflictReport`] JSON object directly from `cursor`.
fn parse_conflict_report(cursor: &mut JsonCursor<'_>) -> Result<SyncConflictReport, SyncError> {
    cursor.expect_byte(b'{', "Conflict entry must be a JSON object")?;
    cursor.skip_whitespace();

    let mut base_excerpt: Option<String> = None;
    let mut base_revision: Option<String> = None;
    let mut block_ids: Vec<String> = Vec::new();
    let mut conflict_copy_path: Option<String> = None;
    let mut conflict_id: Option<String> = None;
    let mut detected_at: Option<NomUtcTimestamp> = None;
    let mut detail: Option<String> = None;
    let mut entity_id: Option<String> = None;
    let mut handler_id: Option<String> = None;
    let mut kind_raw: Option<String> = None;
    let mut local_excerpt: Option<String> = None;
    let mut local_path: Option<String> = None;
    let mut local_revision: Option<String> = None;
    let mut relative_path_raw: Option<String> = None;
    let mut remote_etag: Option<String> = None;
    let mut remote_excerpt: Option<String> = None;
    let mut remote_path: Option<String> = None;
    let mut remote_revision: Option<String> = None;

    if cursor.peek() != Some(b'}') {
        loop {
            let field = cursor.parse_string("conflict entry field name")?;
            cursor.expect_byte(b':', "conflict entry colon")?;
            match field.as_str() {
                "base_excerpt" => {
                    base_excerpt = cursor.parse_optional_string("conflict base_excerpt")?;
                }
                "base_revision" => {
                    base_revision = parse_optional_validated_revision(cursor, "base_revision")?;
                }
                "block_ids" => {
                    block_ids = parse_conflict_block_ids(cursor)?;
                }
                "conflict_copy_path" => {
                    conflict_copy_path =
                        parse_optional_validated_path(cursor, "conflict_copy_path")?;
                }
                "conflict_id" => {
                    conflict_id = Some(cursor.parse_string("conflict_id")?);
                }
                "detected_at" => {
                    detected_at = cursor.parse_optional_timestamp("conflict detected_at")?;
                }
                "detail" => {
                    detail = Some(cursor.parse_string("conflict detail")?);
                }
                "entity_id" => {
                    entity_id = cursor.parse_optional_string("conflict entity_id")?;
                }
                "handler_id" => {
                    handler_id = Some(cursor.parse_string("conflict handler_id")?);
                }
                "kind" => {
                    kind_raw = Some(cursor.parse_string("conflict kind")?);
                }
                "local_excerpt" => {
                    local_excerpt = cursor.parse_optional_string("conflict local_excerpt")?;
                }
                "local_path" => {
                    local_path = parse_optional_validated_path(cursor, "local_path")?;
                }
                "local_revision" => {
                    local_revision = parse_optional_validated_revision(cursor, "local_revision")?;
                }
                "relative_path" => {
                    relative_path_raw = Some(cursor.parse_string("conflict relative_path")?);
                }
                "remote_etag" => {
                    remote_etag = parse_optional_validated_etag(cursor)?;
                }
                "remote_excerpt" => {
                    remote_excerpt = cursor.parse_optional_string("conflict remote_excerpt")?;
                }
                "remote_path" => {
                    remote_path = parse_optional_validated_path(cursor, "remote_path")?;
                }
                "remote_revision" => {
                    remote_revision = parse_optional_validated_revision(cursor, "remote_revision")?;
                }
                _ => {
                    cursor.skip_value(0, "conflict entry unknown field")?;
                }
            }
            cursor.skip_whitespace();
            match cursor.peek() {
                Some(b',') => {
                    cursor.position += 1;
                }
                Some(b'}') => break,
                _ => {
                    return Err(store_error(
                        "Conflict entry parse failed: expected ',' or '}'.",
                    ));
                }
            }
        }
    }
    cursor.expect_byte(b'}', "conflict entry closing brace")?;

    let conflict_id = conflict_id
        .ok_or_else(|| store_error("Missing required string field 'conflict_id' in sync store."))?;
    if !is_valid_conflict_id(&conflict_id) {
        return Err(store_error("Conflict entry has invalid conflict_id."));
    }
    let detail = detail
        .ok_or_else(|| store_error("Missing required string field 'detail' in sync store."))?;
    let handler_id = handler_id
        .ok_or_else(|| store_error("Missing required string field 'handler_id' in sync store."))?;
    let kind_text = kind_raw
        .ok_or_else(|| store_error("Missing required string field 'kind' in sync store."))?;
    let kind = ConflictKind::from_str_name(&kind_text)
        .ok_or_else(|| store_error(format!("Unknown conflict kind '{kind_text}'.")))?;
    let relative_path_text = relative_path_raw.ok_or_else(|| {
        store_error("Missing required string field 'relative_path' in sync store.")
    })?;
    let relative_path = validate_remote_path(&relative_path_text)
        .map_err(|_| store_error("Conflict entry has invalid relative_path."))?;
    let detected_at =
        detected_at.ok_or_else(|| store_error("Conflict detected_at timestamp is invalid."))?;

    Ok(SyncConflictReport {
        base_excerpt,
        base_revision,
        block_ids,
        conflict_copy_path,
        conflict_id,
        detected_at,
        detail,
        entity_id,
        handler_id,
        kind,
        local_excerpt,
        local_path,
        local_revision,
        relative_path,
        remote_etag,
        remote_excerpt,
        remote_path,
        remote_revision,
    })
}

/// Parses an optional or null `block_ids` JSON string array enforcing [`MAX_SYNC_CONFLICT_BLOCK_IDS`].
fn parse_conflict_block_ids(cursor: &mut JsonCursor<'_>) -> Result<Vec<String>, SyncError> {
    cursor.skip_whitespace();
    if cursor.peek() == Some(b'n') {
        cursor.parse_null("conflict block_ids")?;
        return Ok(Vec::new());
    }
    cursor.expect_byte(b'[', "Conflict block_ids must be an array")?;
    cursor.skip_whitespace();
    let mut ids = Vec::new();
    if cursor.peek() == Some(b']') {
        cursor.position += 1;
        return Ok(ids);
    }
    loop {
        if ids.len() >= MAX_SYNC_CONFLICT_BLOCK_IDS {
            return Err(SyncError::StoreLimitExceeded {
                limit: MAX_SYNC_CONFLICT_BLOCK_IDS,
                target: CONFLICTS_LIMIT_TARGET.to_owned(),
            });
        }
        ids.push(cursor.parse_string("Conflict block_ids must contain only strings")?);
        cursor.skip_whitespace();
        match cursor.peek() {
            Some(b',') => {
                cursor.position += 1;
            }
            Some(b']') => {
                cursor.position += 1;
                return Ok(ids);
            }
            _ => {
                return Err(store_error("Conflict block_ids array missing ',' or ']'."));
            }
        }
    }
}

/// Parses an optional strong remote `ETag` JSON string (`null` -> `None`).
fn parse_optional_validated_etag(cursor: &mut JsonCursor<'_>) -> Result<Option<String>, SyncError> {
    let Some(raw) = cursor.parse_optional_string("conflict remote_etag")? else {
        return Ok(None);
    };
    let validated = RemoteEtag::new(&raw)
        .ok_or_else(|| store_error("Sync store contains an invalid remote_etag."))?;
    Ok(Some(validated.as_str().to_owned()))
}

/// Parses an optional vault-relative path JSON string (`null` -> `None`).
fn parse_optional_validated_path(
    cursor: &mut JsonCursor<'_>,
    field: &str,
) -> Result<Option<String>, SyncError> {
    let Some(raw) = cursor.parse_optional_string(field)? else {
        return Ok(None);
    };
    let validated = validate_remote_path(&raw).map_err(|_| {
        store_error(format!(
            "Sync store field '{field}' contains an invalid relative path."
        ))
    })?;
    Ok(Some(validated))
}

/// Parses an optional canonical `sha256:<64-lowercase-hex>` revision field (`null` -> `None`).
fn parse_optional_validated_revision(
    cursor: &mut JsonCursor<'_>,
    field: &str,
) -> Result<Option<String>, SyncError> {
    let Some(raw) = cursor.parse_optional_string(field)? else {
        return Ok(None);
    };
    let parsed = Revision::parse(&raw).map_err(|_| {
        store_error(format!(
            "Sync store field '{field}' contains an invalid revision."
        ))
    })?;
    Ok(Some(parsed.into_string()))
}

/// Parses `previous_remote_etags` array (or `null`), validating up to [`MAX_PREVIOUS_REMOTE_ETAGS`].
fn parse_prior_etags_array(
    cursor: &mut JsonCursor<'_>,
    key: &str,
) -> Result<Vec<String>, SyncError> {
    cursor.skip_whitespace();
    if cursor.peek() == Some(b'n') {
        cursor.parse_null("previous_remote_etags")?;
        return Ok(Vec::new());
    }
    cursor.expect_byte(
        b'[',
        &format!("Baseline entry '{key}' previous_remote_etags must be an array"),
    )?;
    cursor.skip_whitespace();
    let mut etags = Vec::new();
    if cursor.peek() == Some(b']') {
        cursor.position += 1;
        return Ok(etags);
    }
    loop {
        let raw = cursor.parse_string(&format!(
            "Baseline entry '{key}' has non-string previous_remote_etags item"
        ))?;
        if etags.len() < MAX_PREVIOUS_REMOTE_ETAGS {
            let validated = RemoteEtag::new(&raw).ok_or_else(|| {
                store_error(format!(
                    "Baseline entry '{key}' has invalid previous_remote_etags entry."
                ))
            })?;
            etags.push(validated.as_str().to_owned());
        }
        cursor.skip_whitespace();
        match cursor.peek() {
            Some(b',') => {
                cursor.position += 1;
            }
            Some(b']') => {
                cursor.position += 1;
                return Ok(etags);
            }
            _ => {
                return Err(store_error(format!(
                    "Baseline entry '{key}' previous_remote_etags malformed array."
                )));
            }
        }
    }
}

/// Builds a [`SyncError::InvalidStoreData`] with `detail`.
fn store_error(detail: impl Into<String>) -> SyncError {
    SyncError::InvalidStoreData {
        detail: detail.into(),
    }
}

/// Writes one compact [`SyncConflictReport`] JSON object directly into `output`, omitting `None`
/// fields and empty `block_ids`.
fn write_conflict_report(output: &mut String, report: &SyncConflictReport) {
    output.push_str("{\"conflict_id\":");
    write_json_string(output, &report.conflict_id);
    output.push_str(",\"detected_at\":");
    write_json_string(output, &report.detected_at.to_string());
    output.push_str(",\"detail\":");
    write_json_string(output, &report.detail);
    output.push_str(",\"handler_id\":");
    write_json_string(output, &report.handler_id);
    output.push_str(",\"kind\":");
    write_json_string(output, report.kind.as_str());
    output.push_str(",\"relative_path\":");
    write_json_string(output, &report.relative_path);

    if let Some(value) = report.base_excerpt.as_deref() {
        write_optional_string_field(output, "base_excerpt", value);
    }
    if let Some(value) = report.base_revision.as_deref() {
        write_optional_string_field(output, "base_revision", value);
    }
    if !report.block_ids.is_empty() {
        output.push_str(",\"block_ids\":[");
        for (index, block_id) in report.block_ids.iter().enumerate() {
            if index > 0 {
                output.push(',');
            }
            write_json_string(output, block_id);
        }
        output.push(']');
    }
    if let Some(value) = report.conflict_copy_path.as_deref() {
        write_optional_string_field(output, "conflict_copy_path", value);
    }
    if let Some(value) = report.entity_id.as_deref() {
        write_optional_string_field(output, "entity_id", value);
    }
    if let Some(value) = report.local_excerpt.as_deref() {
        write_optional_string_field(output, "local_excerpt", value);
    }
    if let Some(value) = report.local_path.as_deref() {
        write_optional_string_field(output, "local_path", value);
    }
    if let Some(value) = report.local_revision.as_deref() {
        write_optional_string_field(output, "local_revision", value);
    }
    if let Some(value) = report.remote_etag.as_deref() {
        write_optional_string_field(output, "remote_etag", value);
    }
    if let Some(value) = report.remote_excerpt.as_deref() {
        write_optional_string_field(output, "remote_excerpt", value);
    }
    if let Some(value) = report.remote_path.as_deref() {
        write_optional_string_field(output, "remote_path", value);
    }
    if let Some(value) = report.remote_revision.as_deref() {
        write_optional_string_field(output, "remote_revision", value);
    }
    output.push('}');
}

/// Appends an RFC 8259 JSON-escaped quoted string directly into `output` with zero extra allocations.
fn write_json_string(output: &mut String, text: &str) {
    output.push('"');
    let bytes = text.as_bytes();
    let mut chunk_start = 0usize;
    for (index, &byte) in bytes.iter().enumerate() {
        let escaped = match byte {
            b'"' => Some("\\\""),
            b'\\' => Some("\\\\"),
            0x08 => Some("\\b"),
            0x0C => Some("\\f"),
            b'\n' => Some("\\n"),
            b'\r' => Some("\\r"),
            b'\t' => Some("\\t"),
            0x00..=0x1F => None,
            _ => continue,
        };
        if index > chunk_start {
            if let Some(plain) = text.get(chunk_start..index) {
                output.push_str(plain);
            }
        }
        if let Some(literal) = escaped {
            output.push_str(literal);
        } else {
            let _ = write!(output, "\\u{byte:04x}");
        }
        chunk_start = index + 1;
    }
    if chunk_start < bytes.len() {
        if let Some(tail) = text.get(chunk_start..) {
            output.push_str(tail);
        }
    }
    output.push('"');
}

/// Appends `,"<key>":"<escaped_value>"` into `output`.
fn write_optional_string_field(output: &mut String, key: &str, value: &str) {
    output.push(',');
    write_json_string(output, key);
    output.push(':');
    write_json_string(output, value);
}
