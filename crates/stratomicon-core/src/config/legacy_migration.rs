// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Legacy pre-1.0 `config.nom` lexer, parser, canonical serializer, and one-time migration
//! into `STRAT-CONFIG 0.8.0`.

use std::collections::{BTreeMap, BTreeSet};
use std::fmt::Write as _;

use stratomicon_library::{
    generate_unique_entity_id, is_valid_entity_id, is_valid_identifier, NomUtcTimestamp,
};

use crate::error::CoreError;

use super::codec::StoredConfigFile;
use super::types::{
    ConfigDocument, ConfigScope, ConfigTier, ConfigValue, StoredPluginPolicy, StoredVaultRecord,
    MAX_CONFIG_FILE_BYTES, MAX_CONFIG_LIST_ITEMS, MAX_CONFIG_OPTIONS_PER_SCOPE, MAX_CONFIG_SCOPES,
};
use super::validation::{is_valid_plugin_namespace, split_file_handler_value};

/// Initial output buffer capacity reserved when serializing legacy `config.nom` text.
const INITIAL_SERIALIZED_CONFIG_CAPACITY: usize = 512;

/// Maximum permitted byte length for a single lexical token inside `config.nom`.
const MAX_CONFIG_TOKEN_BYTES: usize = 8_192;

impl ConfigDocument {
    /// Serializes this document to canonical `config.nom` plain text.
    #[must_use]
    pub fn to_nom_string(&self) -> String {
        serialize_config_nom(self)
    }
}

impl StoredConfigFile {
    /// Migrates a legacy pre-1.0 [`ConfigDocument`] into a canonical `tier device` `STRAT-CONFIG 0.8.0` file.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when bounds or validation fail.
    pub(crate) fn from_legacy_document(
        legacy: &ConfigDocument,
        now: NomUtcTimestamp,
    ) -> Result<Self, CoreError> {
        let mut stored = Self::new_minimal(ConfigTier::Device, now);
        for (scope, options) in legacy.sections() {
            if options.is_empty() {
                continue;
            }
            match scope {
                ConfigScope::Module(name) if name == "file_handling" || name == "file-handling" => {
                    migrate_legacy_file_handling(&mut stored, options, now)?;
                }
                ConfigScope::Module(name) if name == "plugins" => {
                    migrate_legacy_plugins(&mut stored, options, now)?;
                }
                ConfigScope::Module(name) if name == "vaults" => {
                    migrate_legacy_vaults(&mut stored, options, now)?;
                }
                ConfigScope::Module(_) | ConfigScope::Plugin(_) => {
                    stored.replace_section(scope, options, now)?;
                }
            }
        }
        Ok(stored)
    }
}

/// Internal single-pass lexer state for `config.nom`.
struct ConfigLexer<'a> {
    bytes: &'a [u8],
    index: usize,
    last_emitted_newline: bool,
    line: usize,
}

impl<'a> ConfigLexer<'a> {
    /// Creates a new lexer positioned at byte zero of `source`.
    const fn new(source: &'a str) -> Self {
        Self {
            bytes: source.as_bytes(),
            index: 0,
            last_emitted_newline: true,
            line: 1,
        }
    }

    /// Consumes an LF or CRLF line break and returns a coalesced [`ConfigTokenKind::Newline`].
    fn consume_newline(&mut self, byte_width: usize) -> ConfigToken {
        let line = self.line;
        self.index += byte_width;
        self.line += 1;
        self.last_emitted_newline = true;
        ConfigToken {
            kind: ConfigTokenKind::Newline,
            line,
        }
    }

    /// Scans the next token from `config.nom`, or returns `Ok(None)` at EOF.
    fn next_token(&mut self) -> Result<Option<ConfigToken>, CoreError> {
        self.skip_trivia();
        let Some(&byte) = self.bytes.get(self.index) else {
            return Ok(None);
        };
        let line = self.line;
        match byte {
            b'\r' if self.bytes.get(self.index + 1) == Some(&b'\n') => {
                Ok(Some(self.consume_newline(2)))
            }
            b'\n' => Ok(Some(self.consume_newline(1))),
            b'{' => {
                self.index += 1;
                self.last_emitted_newline = false;
                Ok(Some(ConfigToken {
                    kind: ConfigTokenKind::LeftBrace,
                    line,
                }))
            }
            b'}' => {
                self.index += 1;
                self.last_emitted_newline = false;
                Ok(Some(ConfigToken {
                    kind: ConfigTokenKind::RightBrace,
                    line,
                }))
            }
            b'"' => {
                self.last_emitted_newline = false;
                scan_quoted_token(self.bytes, &mut self.index, line).map(Some)
            }
            _ if is_bare_byte(byte) => {
                self.last_emitted_newline = false;
                scan_bare_token(self.bytes, &mut self.index, line).map(Some)
            }
            _ => Err(CoreError::ConfigUnexpectedToken { line }),
        }
    }

    /// Skips one trivia unit (horizontal whitespace, comment, or redundant line break).
    fn skip_one_trivia_step(&mut self) -> bool {
        let Some(&byte) = self.bytes.get(self.index) else {
            return false;
        };
        match byte {
            b' ' | b'\t' => {
                self.index += 1;
                true
            }
            b'\r'
                if self.last_emitted_newline && self.bytes.get(self.index + 1) == Some(&b'\n') =>
            {
                self.index += 2;
                self.line += 1;
                true
            }
            b'\n' if self.last_emitted_newline => {
                self.index += 1;
                self.line += 1;
                true
            }
            b'#' => {
                skip_comment(self.bytes, &mut self.index);
                true
            }
            _ => false,
        }
    }

    /// Consumes horizontal whitespace, `#` comments, and redundant line breaks.
    fn skip_trivia(&mut self) {
        while self.skip_one_trivia_step() {}
    }
}

/// Single lexical token scanned from `config.nom`.
#[derive(Clone, Debug, Eq, PartialEq)]
struct ConfigToken {
    kind: ConfigTokenKind,
    line: usize,
}

/// Token category recognized in `config.nom`.
#[derive(Clone, Debug, Eq, PartialEq)]
enum ConfigTokenKind {
    Bare(String),
    LeftBrace,
    Newline,
    Quoted(String),
    RightBrace,
}

/// Cursor over tokenized `config.nom` input.
struct TokenCursor<'a> {
    position: usize,
    tokens: &'a [ConfigToken],
}

impl<'a> TokenCursor<'a> {
    /// Creates a new cursor positioned at the start of `tokens`.
    const fn new(tokens: &'a [ConfigToken]) -> Self {
        Self {
            position: 0,
            tokens,
        }
    }

    /// Consumes one option value or terminator token inside an option directive.
    fn consume_option_token(
        &mut self,
        values: &mut Vec<&'a ConfigToken>,
    ) -> Result<bool, CoreError> {
        let Some(token) = self.peek() else {
            return Err(CoreError::ConfigUnexpectedToken {
                line: self.current_line(),
            });
        };
        match token.kind {
            ConfigTokenKind::Bare(_) | ConfigTokenKind::Quoted(_) => {
                if values.len() >= MAX_CONFIG_LIST_ITEMS {
                    return Err(CoreError::ConfigInvalidValue { line: token.line });
                }
                values.push(self.next_token()?);
                Ok(true)
            }
            ConfigTokenKind::LeftBrace => {
                Err(CoreError::ConfigUnexpectedToken { line: token.line })
            }
            ConfigTokenKind::Newline => {
                let _ = self.next_token()?;
                Ok(false)
            }
            ConfigTokenKind::RightBrace => Ok(false),
        }
    }

    /// Returns the line number of the next token or the last consumed token.
    fn current_line(&self) -> usize {
        self.tokens
            .get(self.position)
            .or_else(|| self.tokens.last())
            .map_or(1, |token| token.line)
    }

    /// Consumes a bare keyword matching `expected`.
    fn expect_bare_keyword(&mut self, expected: &str) -> Result<(), CoreError> {
        let token = self.next_token()?;
        match &token.kind {
            ConfigTokenKind::Bare(word) if word == expected => Ok(()),
            _ => Err(CoreError::ConfigUnexpectedToken { line: token.line }),
        }
    }

    /// Consumes a `{` token.
    fn expect_left_brace(&mut self) -> Result<(), CoreError> {
        let token = self.next_token()?;
        if token.kind == ConfigTokenKind::LeftBrace {
            Ok(())
        } else {
            Err(CoreError::ConfigUnexpectedToken { line: token.line })
        }
    }

    /// Consumes a quoted string token and returns its unescaped value.
    fn expect_quoted(&mut self) -> Result<String, CoreError> {
        let token = self.next_token()?;
        match &token.kind {
            ConfigTokenKind::Quoted(text) => Ok(text.clone()),
            _ => Err(CoreError::ConfigUnexpectedToken { line: token.line }),
        }
    }

    /// Consumes a `}` token.
    fn expect_right_brace(&mut self) -> Result<(), CoreError> {
        let token = self.next_token()?;
        if token.kind == ConfigTokenKind::RightBrace {
            Ok(())
        } else {
            Err(CoreError::ConfigUnexpectedToken { line: token.line })
        }
    }

    /// Returns true when no unread tokens remain.
    const fn is_at_end(&self) -> bool {
        self.position >= self.tokens.len()
    }

    /// Advances and returns the next token or `ConfigUnexpectedToken` on unexpected EOF.
    fn next_token(&mut self) -> Result<&'a ConfigToken, CoreError> {
        let line = self.current_line();
        let token = self
            .tokens
            .get(self.position)
            .ok_or(CoreError::ConfigUnexpectedToken { line })?;
        self.position += 1;
        Ok(token)
    }

    /// Peeks at the next token without advancing.
    fn peek(&self) -> Option<&'a ConfigToken> {
        self.tokens.get(self.position)
    }

    /// Skips any consecutive line-break tokens at the cursor.
    fn skip_newlines(&mut self) {
        while matches!(
            self.peek(),
            Some(token) if token.kind == ConfigTokenKind::Newline
        ) {
            self.position += 1;
        }
    }
}

/// Parses a `config.nom` UTF-8 plain-text file into a validated [`ConfigDocument`].
///
/// # Errors
///
/// Returns [`CoreError`] when bounds, lexical rules, grammar, or identifiers fail validation.
pub(crate) fn parse_config_nom(source: &str) -> Result<ConfigDocument, CoreError> {
    if source.len() > MAX_CONFIG_FILE_BYTES {
        return Err(CoreError::ConfigFileTooLarge {
            length: source.len(),
            max_length: MAX_CONFIG_FILE_BYTES,
        });
    }

    let tokens = tokenize_config(source)?;
    let mut cursor = TokenCursor::new(&tokens);
    cursor.expect_bare_keyword("config")?;
    cursor.expect_left_brace()?;

    let mut sections: BTreeMap<ConfigScope, BTreeMap<String, ConfigValue>> = BTreeMap::new();
    loop {
        cursor.skip_newlines();
        let Some(next_token) = cursor.peek() else {
            break;
        };
        if next_token.kind == ConfigTokenKind::RightBrace {
            break;
        }
        let (scope, options) = parse_scope_block(&mut cursor)?;
        if sections.contains_key(&scope) {
            return Err(CoreError::ConfigInvalidScope);
        }
        if sections.len() >= MAX_CONFIG_SCOPES {
            return Err(CoreError::ConfigMaxScopesExceeded {
                max_scopes: MAX_CONFIG_SCOPES,
            });
        }
        sections.insert(scope, options);
    }

    cursor.expect_right_brace()?;
    cursor.skip_newlines();
    if !cursor.is_at_end() {
        return Err(CoreError::ConfigUnexpectedToken {
            line: cursor.current_line(),
        });
    }

    let document = ConfigDocument::from_sections(sections)?;
    Ok(document)
}

/// Serializes a [`ConfigDocument`] into deterministic canonical `config.nom` plain text.
#[must_use]
pub(crate) fn serialize_config_nom(document: &ConfigDocument) -> String {
    let mut output = String::with_capacity(INITIAL_SERIALIZED_CONFIG_CAPACITY);
    output.push_str("# Stratomicon configuration (config.nom)\n\nconfig {\n");

    let mut first_section = true;
    for (scope, options) in document.sections() {
        if !first_section {
            output.push('\n');
        }
        first_section = false;
        write_scope_block(&mut output, scope, options);
    }

    output.push_str("}\n");
    output
}

/// Appends an escaped quoted `.nom` string literal onto `output`.
fn append_quoted(output: &mut String, text: &str) {
    output.push('"');
    for character in text.chars() {
        match character {
            '\\' => output.push_str("\\\\"),
            '"' => output.push_str("\\\""),
            '\n' => output.push_str("\\n"),
            '\r' => output.push_str("\\r"),
            '\t' => output.push_str("\\t"),
            other => output.push(other),
        }
    }
    output.push('"');
}

/// Decodes one supported backslash escape sequence byte.
fn decode_escape_byte(escaped: Option<u8>, line: usize) -> Result<u8, CoreError> {
    match escaped {
        Some(b'\\') => Ok(b'\\'),
        Some(b'"') => Ok(b'"'),
        Some(b'n') => Ok(b'\n'),
        Some(b'r') => Ok(b'\r'),
        Some(b't') => Ok(b'\t'),
        _ => Err(CoreError::ConfigInvalidEscape { line }),
    }
}

/// Decodes one raw or escaped byte from a quoted string, advancing `index` (`Ok(None)` at closing `"`).
fn decode_quoted_byte(
    bytes: &[u8],
    index: &mut usize,
    line: usize,
) -> Result<Option<u8>, CoreError> {
    let byte = bytes[*index];
    if byte == b'"' {
        *index += 1;
        return Ok(None);
    }
    if byte == b'\n' || byte == b'\r' {
        return Err(CoreError::ConfigUnterminatedString { line });
    }
    if byte < 0x20 || byte == 0x7F {
        return Err(CoreError::ConfigControlCharacter { line });
    }
    let decoded_byte = if byte == b'\\' {
        *index += 1;
        decode_escape_byte(bytes.get(*index).copied(), line)?
    } else {
        byte
    };
    *index += 1;
    Ok(Some(decoded_byte))
}

/// Returns true when `byte` is permitted inside a bare `config.nom` token.
const fn is_bare_byte(byte: u8) -> bool {
    byte.is_ascii_alphanumeric() || byte == b'_' || byte == b'-'
}

/// Migrates legacy `section "file_handling"` entries into `file-handling` `handler <ext>` sub-blocks.
fn migrate_legacy_file_handling(
    stored: &mut StoredConfigFile,
    options: &BTreeMap<String, ConfigValue>,
    now: NomUtcTimestamp,
) -> Result<(), CoreError> {
    for (extension_key, value) in options {
        if let ConfigValue::String(raw_handler) = value {
            if let Ok((action, plugin_id)) = split_file_handler_value(raw_handler) {
                stored.set_file_handler(extension_key, Some((action, plugin_id)), now)?;
            }
        }
    }
    Ok(())
}

/// Migrates legacy `section "plugins"` lists into `plugins` `plugin <id>` sub-blocks.
fn migrate_legacy_plugins(
    stored: &mut StoredConfigFile,
    options: &BTreeMap<String, ConfigValue>,
    now: NomUtcTimestamp,
) -> Result<(), CoreError> {
    let allow_external = matches!(options.get("allow_external"), Some(ConfigValue::Bool(true)));
    let wasm_enabled = !matches!(options.get("wasm_enabled"), Some(ConfigValue::Bool(false)));
    let mut policies: BTreeMap<String, StoredPluginPolicy> = BTreeMap::new();
    if let Some(ConfigValue::StringList(disabled)) = options.get("disabled") {
        for plugin_id in disabled {
            if is_valid_plugin_namespace(plugin_id) {
                policies.entry(plugin_id.clone()).or_default().enabled = Some(false);
            }
        }
    }
    stored.set_plugin_policies(allow_external, wasm_enabled, &policies, now)
}

/// Migrates legacy `section "vaults"` into ordered `vault <10-char Base62>` sub-blocks (`Appendix C`).
fn migrate_legacy_vaults(
    stored: &mut StoredConfigFile,
    options: &BTreeMap<String, ConfigValue>,
    now: NomUtcTimestamp,
) -> Result<(), CoreError> {
    let mut ordered_legacy_ids = Vec::new();
    let mut seen_legacy_ids = BTreeSet::new();
    if let Some(ConfigValue::StringList(raw_ids)) = options.get("vault_ids") {
        for candidate in raw_ids {
            if options.contains_key(candidate) && seen_legacy_ids.insert(candidate.as_str()) {
                ordered_legacy_ids.push(candidate.clone());
            }
        }
    }
    for key in options.keys() {
        if key != "active_id" && key != "vault_ids" && seen_legacy_ids.insert(key.as_str()) {
            ordered_legacy_ids.push(key.clone());
        }
    }

    let mut id_remap = BTreeMap::new();
    let mut used_ids = BTreeSet::new();
    let mut records = Vec::with_capacity(ordered_legacy_ids.len());
    for legacy_id in ordered_legacy_ids {
        let Some(ConfigValue::String(path)) = options.get(&legacy_id) else {
            continue;
        };
        let new_id = if is_valid_entity_id(&legacy_id) && used_ids.insert(legacy_id.clone()) {
            legacy_id.clone()
        } else {
            let generated = generate_unique_entity_id(|candidate| used_ids.contains(candidate))
                .ok_or(CoreError::ConfigMaxScopesExceeded {
                    max_scopes: MAX_CONFIG_SCOPES,
                })?;
            used_ids.insert(generated.clone());
            generated
        };
        id_remap.insert(legacy_id, new_id.clone());
        records.push(StoredVaultRecord {
            id: new_id,
            path: path.clone(),
        });
    }

    let active_id = match options.get("active_id") {
        Some(ConfigValue::String(raw_active)) => id_remap.get(raw_active).cloned(),
        _ => None,
    };
    stored.set_vault_registry(&records, active_id.as_deref(), now)
}

/// Parses one `option` or `option_list` directive inside a scope block.
fn parse_option_statement(
    cursor: &mut TokenCursor<'_>,
) -> Result<(String, ConfigValue), CoreError> {
    let keyword_token = cursor.next_token()?;
    let directive = match &keyword_token.kind {
        ConfigTokenKind::Bare(word) => word.as_str(),
        _ => {
            return Err(CoreError::ConfigUnexpectedToken {
                line: keyword_token.line,
            })
        }
    };

    let key = cursor.expect_quoted()?;
    if !is_valid_identifier(&key) {
        return Err(CoreError::ConfigInvalidKey);
    }

    let mut raw_values = Vec::new();
    while cursor.consume_option_token(&mut raw_values)? {}

    let value = match directive {
        "option" => parse_option_value(&raw_values, keyword_token.line)?,
        "option_list" => parse_string_list_value(&raw_values)?,
        _ => {
            return Err(CoreError::ConfigUnexpectedToken {
                line: keyword_token.line,
            })
        }
    };
    value.validate()?;
    Ok((key, value))
}

/// Parses one or more value tokens for an `option "<key>" <value...>` directive.
fn parse_option_value(
    tokens: &[&ConfigToken],
    statement_line: usize,
) -> Result<ConfigValue, CoreError> {
    if tokens.is_empty() {
        return Err(CoreError::ConfigInvalidValue {
            line: statement_line,
        });
    }
    if tokens.len() == 1 {
        let token = tokens[0];
        return match &token.kind {
            ConfigTokenKind::Quoted(text) => Ok(ConfigValue::String(text.clone())),
            ConfigTokenKind::Bare(word) if word == "true" => Ok(ConfigValue::Bool(true)),
            ConfigTokenKind::Bare(word) if word == "false" => Ok(ConfigValue::Bool(false)),
            ConfigTokenKind::Bare(word) => word
                .parse::<i64>()
                .map(ConfigValue::Integer)
                .map_err(|_| CoreError::ConfigInvalidValue { line: token.line }),
            _ => Err(CoreError::ConfigUnexpectedToken { line: token.line }),
        };
    }

    parse_string_list_value(tokens)
}

/// Parses a `section "<module>" { ... }` or `plugin "<id>" { ... }` block.
fn parse_scope_block(
    cursor: &mut TokenCursor<'_>,
) -> Result<(ConfigScope, BTreeMap<String, ConfigValue>), CoreError> {
    let kind_token = cursor.next_token()?;
    let scope_kind = match &kind_token.kind {
        ConfigTokenKind::Bare(word) => word.as_str(),
        _ => {
            return Err(CoreError::ConfigUnexpectedToken {
                line: kind_token.line,
            })
        }
    };

    let scope_name = cursor.expect_quoted()?;
    let scope = match scope_kind {
        "section" => ConfigScope::module(scope_name)?,
        "plugin" => ConfigScope::plugin(scope_name)?,
        _ => {
            return Err(CoreError::ConfigUnexpectedToken {
                line: kind_token.line,
            })
        }
    };

    cursor.expect_left_brace()?;
    let mut options = BTreeMap::new();
    loop {
        cursor.skip_newlines();
        let Some(token) = cursor.peek() else {
            break;
        };
        if token.kind == ConfigTokenKind::RightBrace {
            break;
        }
        let (key, value) = parse_option_statement(cursor)?;
        if !options.contains_key(&key) && options.len() >= MAX_CONFIG_OPTIONS_PER_SCOPE {
            return Err(CoreError::ConfigMaxOptionsExceeded {
                max_options: MAX_CONFIG_OPTIONS_PER_SCOPE,
            });
        }
        options.insert(key, value);
    }
    cursor.expect_right_brace()?;

    Ok((scope, options))
}

/// Parses zero or more quoted string tokens into [`ConfigValue::StringList`].
fn parse_string_list_value(tokens: &[&ConfigToken]) -> Result<ConfigValue, CoreError> {
    let mut items = Vec::with_capacity(tokens.len());
    for token in tokens {
        match &token.kind {
            ConfigTokenKind::Quoted(text) => items.push(text.clone()),
            _ => return Err(CoreError::ConfigInvalidValue { line: token.line }),
        }
    }
    Ok(ConfigValue::StringList(items))
}

/// Scans a bare ASCII identifier, boolean, or signed integer token starting at `index`.
fn scan_bare_token(bytes: &[u8], index: &mut usize, line: usize) -> Result<ConfigToken, CoreError> {
    let start = *index;
    while *index < bytes.len() && is_bare_byte(bytes[*index]) {
        if *index - start >= MAX_CONFIG_TOKEN_BYTES {
            return Err(CoreError::ConfigValueTooLarge {
                length: *index - start + 1,
                max_length: MAX_CONFIG_TOKEN_BYTES,
            });
        }
        *index += 1;
    }

    let raw = std::str::from_utf8(&bytes[start..*index])
        .map_err(|_| CoreError::ConfigUnexpectedToken { line })?;
    Ok(ConfigToken {
        kind: ConfigTokenKind::Bare(raw.to_owned()),
        line,
    })
}

/// Scans a quoted string starting at the opening `"` byte at `index`.
fn scan_quoted_token(
    bytes: &[u8],
    index: &mut usize,
    line: usize,
) -> Result<ConfigToken, CoreError> {
    *index += 1;
    let mut decoded = Vec::new();
    while *index < bytes.len() {
        let Some(next_byte) = decode_quoted_byte(bytes, index, line)? else {
            let text = String::from_utf8(decoded)
                .map_err(|_| CoreError::ConfigUnexpectedToken { line })?;
            return Ok(ConfigToken {
                kind: ConfigTokenKind::Quoted(text),
                line,
            });
        };
        if decoded.len() >= MAX_CONFIG_TOKEN_BYTES {
            return Err(CoreError::ConfigValueTooLarge {
                length: decoded.len() + 1,
                max_length: MAX_CONFIG_TOKEN_BYTES,
            });
        }
        decoded.push(next_byte);
    }

    Err(CoreError::ConfigUnterminatedString { line })
}

/// Skips an inline `#` comment through the end of the current line.
fn skip_comment(bytes: &[u8], index: &mut usize) {
    while *index < bytes.len() && bytes[*index] != b'\n' {
        *index += 1;
    }
}

/// Tokenizes `config.nom` source in a single `O(N)` quote-aware and comment-aware pass.
fn tokenize_config(source: &str) -> Result<Vec<ConfigToken>, CoreError> {
    let mut lexer = ConfigLexer::new(source);
    let mut tokens = Vec::new();
    while let Some(token) = lexer.next_token()? {
        tokens.push(token);
    }
    Ok(tokens)
}

/// Writes one indented `option` or `option_list` directive line onto `output`.
fn write_option_line(output: &mut String, key: &str, value: &ConfigValue) {
    match value {
        ConfigValue::Bool(flag) => {
            output.push_str("        option ");
            append_quoted(output, key);
            output.push(' ');
            output.push_str(if *flag { "true" } else { "false" });
            output.push('\n');
        }
        ConfigValue::Integer(number) => {
            output.push_str("        option ");
            append_quoted(output, key);
            let _ = writeln!(output, " {number}");
        }
        ConfigValue::String(text) => {
            output.push_str("        option ");
            append_quoted(output, key);
            output.push(' ');
            append_quoted(output, text);
            output.push('\n');
        }
        ConfigValue::StringList(items) => {
            output.push_str("        option_list ");
            append_quoted(output, key);
            for item in items {
                output.push(' ');
                append_quoted(output, item);
            }
            output.push('\n');
        }
    }
}

/// Writes one `section "<name>" { ... }` or `plugin "<id>" { ... }` block onto `output`.
fn write_scope_block(
    output: &mut String,
    scope: &ConfigScope,
    options: &BTreeMap<String, ConfigValue>,
) {
    match scope {
        ConfigScope::Module(name) => {
            output.push_str("    section ");
            append_quoted(output, name);
        }
        ConfigScope::Plugin(plugin_id) => {
            output.push_str("    plugin ");
            append_quoted(output, plugin_id);
        }
    }
    output.push_str(" {\n");

    for (key, value) in options {
        write_option_line(output, key, value);
    }

    output.push_str("    }\n");
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn config_nom_round_trips_modules_plugins_and_all_value_types() {
        let mut document = ConfigDocument::with_defaults();
        document
            .set(
                ConfigScope::plugin("pdf").expect("valid plugin scope"),
                "default_zoom",
                ConfigValue::Integer(125),
            )
            .expect("integer option must set");
        document
            .set(
                ConfigScope::plugin("pdf").expect("valid plugin scope"),
                "recent_tags",
                ConfigValue::StringList(vec!["guide".into(), "core".into()]),
            )
            .expect("list option must set");
        document
            .set(
                ConfigScope::plugin("pdf").expect("valid plugin scope"),
                "empty_list",
                ConfigValue::StringList(Vec::new()),
            )
            .expect("empty list must set");
        document
            .set(
                ConfigScope::module("global").expect("valid module scope"),
                "escaped_note",
                ConfigValue::String("Line 1\nLine \"2\" \\ end".into()),
            )
            .expect("escaped string must set");

        let serialized = serialize_config_nom(&document);
        assert!(
            !serialized.contains(";\n"),
            "canonical config.nom output must not terminate statements with semicolons"
        );
        assert!(serialized.contains("        option \"default_zoom\" 125\n"));
        let parsed = parse_config_nom(&serialized).expect("canonical config.nom must parse");
        assert_eq!(parsed, document);
        assert_eq!(serialize_config_nom(&parsed), serialized);
    }

    #[test]
    fn config_parser_rejects_semicolons_unscoped_options_escapes_control_bytes_and_bounds() {
        let with_semicolon =
            "config {\n    section \"global\" {\n        option \"theme\" \"dark\";\n    }\n}\n";
        assert!(matches!(
            parse_config_nom(with_semicolon),
            Err(CoreError::ConfigUnexpectedToken { line: 3 })
        ));

        let single_line_valid = "config { section \"global\" { option \"theme\" \"dark\" } }";
        let single_parsed =
            parse_config_nom(single_line_valid).expect("single-line config block must parse");
        assert_eq!(
            single_parsed.get(
                &ConfigScope::module("global").expect("valid scope"),
                "theme"
            ),
            Some(&ConfigValue::String("dark".into()))
        );

        let unscoped = "config { option \"theme\" \"dark\" }";
        assert!(matches!(
            parse_config_nom(unscoped),
            Err(CoreError::ConfigUnexpectedToken { .. })
        ));

        let invalid_escape = "config { section \"global\" { option \"a\" \"bad\\q\" } }";
        assert!(matches!(
            parse_config_nom(invalid_escape),
            Err(CoreError::ConfigInvalidEscape { .. })
        ));

        let control_char = "config { section \"global\" { option \"a\" \"bad\x01\" } }";
        assert!(matches!(
            parse_config_nom(control_char),
            Err(CoreError::ConfigControlCharacter { .. })
        ));

        let unterminated = "config { section \"global\" { option \"a\" \"open\n } }";
        assert!(matches!(
            parse_config_nom(unterminated),
            Err(CoreError::ConfigUnterminatedString { .. })
        ));

        let oversized = " ".repeat(MAX_CONFIG_FILE_BYTES + 1);
        assert!(matches!(
            parse_config_nom(&oversized),
            Err(CoreError::ConfigFileTooLarge { .. })
        ));
    }
}
