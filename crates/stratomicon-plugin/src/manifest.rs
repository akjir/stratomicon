// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Single-pass `.nom` parser for `plugin.nom` plugin manifests.

use crate::error::PluginError;
use crate::manifest_lexer::{self, ManifestToken, ManifestTokenKind};
use crate::sync_contract::{
    ConflictResolutionPolicy, ExternalChangePolicy, MemoryAuthority, SyncHookKind, SyncRuleSpec,
    SyncStrategy,
};

pub use crate::manifest_types::{
    is_valid_custom_element_tag, is_valid_plugin_identifier, normalize_plugin_relative_path,
    FileHandlerMode, FileHandlerSpec, PluginManifest, PluginOrigin, PluginPermission, UiRegion,
    UiSlotAlignment, UiSlotSpec, UiSpec, WasmDependencyMode, WasmMode, WasmSpec,
    DEFAULT_HANDLER_PRIORITY, DEFAULT_UI_SLOT_ORDER, MAX_MANIFEST_FILE_HANDLERS,
    MAX_MANIFEST_IDENTIFIER_BYTES, MAX_MANIFEST_UI_SLOTS, MAX_PLUGIN_ASSET_PATH_BYTES,
};

/// Maximum permitted arguments per statement inside a `plugin.nom` manifest.
pub const MAX_MANIFEST_ARGS: usize = 32;

/// Maximum permitted brace nesting depth (`plugin` containing section blocks).
pub const MAX_MANIFEST_DEPTH: usize = 2;

/// Maximum permitted statements inside a manifest section block.
pub const MAX_MANIFEST_STATEMENTS: usize = 64;

/// Internal accumulator populated while parsing `plugin "<id>" { ... }`.
struct ManifestBuilder {
    description: String,
    file_handlers: Vec<FileHandlerSpec>,
    id: String,
    name: Option<String>,
    origin: Option<PluginOrigin>,
    permissions: Vec<PluginPermission>,
    required: bool,
    sync: Option<SyncRuleSpec>,
    ui: Option<UiSpec>,
    ui_slots: Vec<UiSlotSpec>,
    version: Option<String>,
    wasm: Option<WasmSpec>,
}

impl ManifestBuilder {
    /// Creates an empty manifest builder for `id`.
    const fn new(id: String) -> Self {
        Self {
            description: String::new(),
            file_handlers: Vec::new(),
            id,
            name: None,
            origin: None,
            permissions: Vec::new(),
            required: false,
            sync: None,
            ui: None,
            ui_slots: Vec::new(),
            version: None,
            wasm: None,
        }
    }

    /// Applies one top-level directive statement inside `plugin "<id>" { ... }`.
    fn apply_statement(&mut self, statement: &RawStatement) -> Result<(), PluginError> {
        match statement.keyword.as_str() {
            "description" => {
                self.description = single_quoted_arg(statement)?;
                Ok(())
            }
            "name" => {
                self.name = Some(single_quoted_arg(statement)?);
                Ok(())
            }
            "origin" => {
                let raw = single_quoted_arg(statement)?;
                let parsed =
                    PluginOrigin::from_str_name(&raw).ok_or(PluginError::ManifestInvalidValue {
                        line: statement.line,
                    })?;
                self.origin = Some(parsed);
                Ok(())
            }
            "permissions" => {
                self.permissions = parse_permissions(statement)?;
                Ok(())
            }
            "required" => {
                self.required = parse_bool_arg(statement)?;
                Ok(())
            }
            "version" => {
                self.version = Some(single_quoted_arg(statement)?);
                Ok(())
            }
            _ => Err(PluginError::ManifestUnexpectedToken {
                line: statement.line,
            }),
        }
    }

    /// Finalizes and validates the constructed [`PluginManifest`].
    fn build(self) -> Result<PluginManifest, PluginError> {
        let name = self
            .name
            .ok_or(PluginError::ManifestMissingField { field: "name" })?;
        let version = self
            .version
            .ok_or(PluginError::ManifestMissingField { field: "version" })?;

        let manifest = PluginManifest {
            description: self.description,
            file_handlers: self.file_handlers,
            id: self.id,
            name,
            origin: self.origin,
            permissions: self.permissions,
            required: self.required,
            sync: self.sync,
            ui: self.ui,
            ui_slots: self.ui_slots,
            version,
            wasm: self.wasm,
        };
        manifest.validate()?;
        Ok(manifest)
    }
}

/// Parsed directive statement inside a manifest block.
struct RawStatement {
    arguments: Vec<ManifestToken>,
    keyword: String,
    line: usize,
}

/// Cursor walking lexed `plugin.nom` tokens in a single pass.
struct TokenCursor<'a> {
    position: usize,
    tokens: &'a [ManifestToken],
}

impl<'a> TokenCursor<'a> {
    /// Creates a cursor positioned at token index zero.
    const fn new(tokens: &'a [ManifestToken]) -> Self {
        Self {
            position: 0,
            tokens,
        }
    }

    /// Consumes one argument or terminator token inside a directive statement.
    fn consume_statement_token(
        &mut self,
        token: &ManifestToken,
        arguments: &mut Vec<ManifestToken>,
    ) -> Result<bool, PluginError> {
        match token.kind {
            ManifestTokenKind::Bare(_) | ManifestTokenKind::Quoted(_) => {
                if arguments.len() >= MAX_MANIFEST_ARGS {
                    return Err(PluginError::ManifestMaxArgsExceeded {
                        max_arguments: MAX_MANIFEST_ARGS,
                    });
                }
                arguments.push(token.clone());
                self.position += 1;
                Ok(true)
            }
            ManifestTokenKind::LeftBrace => Err(PluginError::ManifestMaxDepthExceeded {
                max_depth: MAX_MANIFEST_DEPTH,
            }),
            ManifestTokenKind::Newline => {
                self.position += 1;
                Ok(false)
            }
            ManifestTokenKind::RightBrace => Ok(false),
        }
    }

    /// Consumes the next token expecting a bare keyword.
    fn expect_bare(&mut self) -> Result<(String, usize), PluginError> {
        let token = self.next_required()?;
        match &token.kind {
            ManifestTokenKind::Bare(value) => Ok((value.clone(), token.line)),
            ManifestTokenKind::LeftBrace
            | ManifestTokenKind::Newline
            | ManifestTokenKind::Quoted(_)
            | ManifestTokenKind::RightBrace => {
                Err(PluginError::ManifestUnexpectedToken { line: token.line })
            }
        }
    }

    /// Consumes the next token expecting `{`.
    fn expect_left_brace(&mut self) -> Result<(), PluginError> {
        let token = self.next_required()?;
        if token.kind == ManifestTokenKind::LeftBrace {
            Ok(())
        } else {
            Err(PluginError::ManifestUnexpectedToken { line: token.line })
        }
    }

    /// Consumes the next token expecting a quoted string.
    fn expect_quoted(&mut self) -> Result<(String, usize), PluginError> {
        let token = self.next_required()?;
        match &token.kind {
            ManifestTokenKind::Quoted(value) => Ok((value.clone(), token.line)),
            ManifestTokenKind::Bare(_)
            | ManifestTokenKind::LeftBrace
            | ManifestTokenKind::Newline
            | ManifestTokenKind::RightBrace => {
                Err(PluginError::ManifestUnexpectedToken { line: token.line })
            }
        }
    }

    /// Consumes the next token expecting `}`.
    fn expect_right_brace(&mut self) -> Result<(), PluginError> {
        let token = self.next_required()?;
        if token.kind == ManifestTokenKind::RightBrace {
            Ok(())
        } else {
            Err(PluginError::ManifestUnexpectedToken { line: token.line })
        }
    }

    /// Returns the last observed line number or `1` when empty.
    fn last_line(&self) -> usize {
        self.tokens
            .get(self.position.saturating_sub(1))
            .map_or(1, |token| token.line)
    }

    /// Consumes the next token or errors on premature end of input.
    fn next_required(&mut self) -> Result<&'a ManifestToken, PluginError> {
        let Some(token) = self.tokens.get(self.position) else {
            return Err(PluginError::ManifestUnexpectedToken {
                line: self.last_line(),
            });
        };
        self.position += 1;
        Ok(token)
    }

    /// Peeks at the next token without advancing.
    fn peek(&self) -> Option<&'a ManifestToken> {
        self.tokens.get(self.position)
    }

    /// Reads directive arguments up to a line break or closing `}`, rejecting nested `{` blocks.
    fn read_statement_arguments(
        &mut self,
        keyword: String,
        line: usize,
    ) -> Result<RawStatement, PluginError> {
        let mut arguments = Vec::new();
        while let Some(token) = self.peek() {
            if !self.consume_statement_token(token, &mut arguments)? {
                return Ok(RawStatement {
                    arguments,
                    keyword,
                    line,
                });
            }
        }
        Err(PluginError::ManifestUnexpectedToken { line })
    }

    /// Skips any consecutive line-break tokens at the cursor.
    fn skip_newlines(&mut self) {
        while matches!(
            self.peek(),
            Some(token) if token.kind == ManifestTokenKind::Newline
        ) {
            self.position += 1;
        }
    }
}

/// Internal accumulator populated while parsing a `ui_slot "<id>" { ... }` block.
struct UiSlotAccumulator {
    align: Option<UiSlotAlignment>,
    default: bool,
    icon: Option<String>,
    order: u32,
    region: Option<UiRegion>,
    tabs: bool,
    tag_name: Option<String>,
    title: Option<String>,
}

impl UiSlotAccumulator {
    /// Creates an empty [`UiSlotAccumulator`] with canonical defaults.
    const fn new() -> Self {
        Self {
            align: None,
            default: false,
            icon: None,
            order: DEFAULT_UI_SLOT_ORDER,
            region: None,
            tabs: false,
            tag_name: None,
            title: None,
        }
    }
}

/// Parses a complete `plugin.nom` plain-text manifest into a validated [`PluginManifest`].
///
/// # Errors
///
/// Returns [`PluginError`] when lexical scanning, syntax, bounds, or semantic checks fail.
pub fn parse_plugin_manifest(source: &str) -> Result<PluginManifest, PluginError> {
    let tokens = manifest_lexer::tokenize_manifest(source)?;
    let mut cursor = TokenCursor::new(&tokens);

    let (keyword, line) = cursor.expect_bare()?;
    if keyword != "plugin" {
        return Err(PluginError::ManifestUnexpectedToken { line });
    }
    let (plugin_id, _) = cursor.expect_quoted()?;
    cursor.expect_left_brace()?;

    let mut builder = ManifestBuilder::new(plugin_id);
    parse_plugin_body(&mut cursor, &mut builder)?;
    cursor.expect_right_brace()?;
    cursor.skip_newlines();

    if let Some(trailing) = cursor.peek() {
        return Err(PluginError::ManifestUnexpectedToken {
            line: trailing.line,
        });
    }

    builder.build()
}

/// Extracts all arguments of a statement as quoted strings.
fn all_quoted_args(statement: &RawStatement) -> Result<Vec<String>, PluginError> {
    let mut values = Vec::with_capacity(statement.arguments.len());
    for token in &statement.arguments {
        match &token.kind {
            ManifestTokenKind::Quoted(value) => values.push(value.clone()),
            ManifestTokenKind::Bare(_)
            | ManifestTokenKind::LeftBrace
            | ManifestTokenKind::Newline
            | ManifestTokenKind::RightBrace => {
                return Err(PluginError::ManifestUnexpectedToken { line: token.line });
            }
        }
    }
    Ok(values)
}

/// Applies one directive statement to a [`FileHandlerSpec`] accumulator.
fn apply_file_handler_statement(
    extensions: &mut Vec<String>,
    mime_types: &mut Vec<String>,
    mode: &mut FileHandlerMode,
    priority: &mut u32,
    statement: &RawStatement,
) -> Result<(), PluginError> {
    match statement.keyword.as_str() {
        "extensions" => {
            *extensions = parse_extensions(statement)?;
            Ok(())
        }
        "mime_types" => {
            *mime_types = parse_mime_types(statement)?;
            Ok(())
        }
        "mode" => {
            let raw = single_quoted_arg(statement)?;
            *mode =
                FileHandlerMode::from_str_name(&raw).ok_or(PluginError::ManifestInvalidValue {
                    line: statement.line,
                })?;
            Ok(())
        }
        "priority" => {
            *priority = parse_priority_arg(statement)?;
            Ok(())
        }
        _ => Err(PluginError::ManifestUnexpectedToken {
            line: statement.line,
        }),
    }
}

/// Applies one directive statement to a [`SyncRuleSpec`] accumulator.
fn apply_sync_statement(
    rules: &mut SyncRuleSpec,
    statement: &RawStatement,
) -> Result<(), PluginError> {
    match statement.keyword.as_str() {
        "memory_authority" => {
            let raw = single_quoted_arg(statement)?;
            rules.memory_authority =
                MemoryAuthority::from_str_name(&raw).ok_or(PluginError::ManifestInvalidValue {
                    line: statement.line,
                })?;
            Ok(())
        }
        "on_conflict" => {
            let raw = single_quoted_arg(statement)?;
            rules.on_conflict = ConflictResolutionPolicy::from_str_name(&raw).ok_or(
                PluginError::ManifestInvalidValue {
                    line: statement.line,
                },
            )?;
            Ok(())
        }
        "strategy" => {
            let raw = single_quoted_arg(statement)?;
            rules.strategy =
                SyncStrategy::from_str_name(&raw).ok_or(PluginError::ManifestInvalidValue {
                    line: statement.line,
                })?;
            Ok(())
        }
        "watch_external_changes" => {
            let raw = single_quoted_arg(statement)?;
            rules.watch_external_changes = ExternalChangePolicy::from_str_name(&raw).ok_or(
                PluginError::ManifestInvalidValue {
                    line: statement.line,
                },
            )?;
            Ok(())
        }
        _ => Err(PluginError::ManifestUnexpectedToken {
            line: statement.line,
        }),
    }
}

/// Applies one directive statement to a [`UiSlotAccumulator`].
fn apply_ui_slot_statement(
    accumulator: &mut UiSlotAccumulator,
    statement: &RawStatement,
) -> Result<(), PluginError> {
    match statement.keyword.as_str() {
        "align" => {
            let raw = single_quoted_arg(statement)?;
            accumulator.align = Some(UiSlotAlignment::from_str_name(&raw).ok_or(
                PluginError::ManifestInvalidValue {
                    line: statement.line,
                },
            )?);
            Ok(())
        }
        "default" => {
            accumulator.default = parse_bool_arg(statement)?;
            Ok(())
        }
        "icon" => {
            let raw = single_quoted_arg(statement)?;
            if !is_valid_plugin_identifier(&raw) {
                return Err(PluginError::ManifestInvalidValue {
                    line: statement.line,
                });
            }
            accumulator.icon = Some(raw);
            Ok(())
        }
        "order" => {
            accumulator.order = parse_priority_arg(statement)?;
            Ok(())
        }
        "region" => {
            let raw = single_quoted_arg(statement)?;
            accumulator.region = Some(UiRegion::from_str_name(&raw).ok_or(
                PluginError::ManifestInvalidValue {
                    line: statement.line,
                },
            )?);
            Ok(())
        }
        "tabs" => {
            accumulator.tabs = parse_bool_arg(statement)?;
            Ok(())
        }
        "tag_name" => {
            let raw = single_quoted_arg(statement)?;
            if !is_valid_custom_element_tag(&raw) {
                return Err(PluginError::ManifestInvalidValue {
                    line: statement.line,
                });
            }
            accumulator.tag_name = Some(raw);
            Ok(())
        }
        "title" => {
            let raw = single_quoted_arg(statement)?;
            if raw.trim().is_empty() {
                return Err(PluginError::ManifestInvalidValue {
                    line: statement.line,
                });
            }
            accumulator.title = Some(raw);
            Ok(())
        }
        _ => Err(PluginError::ManifestUnexpectedToken {
            line: statement.line,
        }),
    }
}

/// Normalizes a single extension string to lowercase with a leading dot (for example `.pdf`).
fn normalize_extension(raw: &str, line: usize) -> Result<String, PluginError> {
    let trimmed = raw.trim();
    let stripped = trimmed.strip_prefix('.').unwrap_or(trimmed);
    if stripped.is_empty() || stripped.len() > 32 {
        return Err(PluginError::ManifestInvalidValue { line });
    }
    if !stripped
        .bytes()
        .all(|byte| byte.is_ascii_alphanumeric() || byte == b'_' || byte == b'-' || byte == b'+')
    {
        return Err(PluginError::ManifestInvalidValue { line });
    }
    Ok(format!(".{}", stripped.to_ascii_lowercase()))
}

/// Parses a bare boolean (`true` or `false`) directive argument.
fn parse_bool_arg(statement: &RawStatement) -> Result<bool, PluginError> {
    if statement.arguments.len() != 1 {
        return Err(PluginError::ManifestUnexpectedToken {
            line: statement.line,
        });
    }
    let ManifestTokenKind::Bare(raw_value) = &statement.arguments[0].kind else {
        return Err(PluginError::ManifestInvalidValue {
            line: statement.line,
        });
    };
    match raw_value.as_str() {
        "true" => Ok(true),
        "false" => Ok(false),
        _ => Err(PluginError::ManifestInvalidValue {
            line: statement.line,
        }),
    }
}

/// Parses a quoted extension list inside a `file_handler` block.
fn parse_extensions(statement: &RawStatement) -> Result<Vec<String>, PluginError> {
    let raw_values = all_quoted_args(statement)?;
    if raw_values.is_empty() {
        return Err(PluginError::ManifestInvalidValue {
            line: statement.line,
        });
    }
    let mut normalized = Vec::with_capacity(raw_values.len());
    for raw in raw_values {
        normalized.push(normalize_extension(&raw, statement.line)?);
    }
    Ok(normalized)
}

/// Parses a `file_handler { ... }` manifest section block.
fn parse_file_handler_block(cursor: &mut TokenCursor<'_>) -> Result<FileHandlerSpec, PluginError> {
    cursor.expect_left_brace()?;
    let statements = read_section_statements(cursor)?;
    cursor.expect_right_brace()?;

    let mut extensions = Vec::new();
    let mut mime_types = Vec::new();
    let mut mode = FileHandlerMode::View;
    let mut priority = DEFAULT_HANDLER_PRIORITY;

    for statement in &statements {
        apply_file_handler_statement(
            &mut extensions,
            &mut mime_types,
            &mut mode,
            &mut priority,
            statement,
        )?;
    }

    if extensions.is_empty() && mime_types.is_empty() {
        return Err(PluginError::ManifestMissingField {
            field: "extensions",
        });
    }

    Ok(FileHandlerSpec {
        extensions,
        mime_types,
        mode,
        priority,
    })
}

/// Parses a quoted MIME type list inside a `file_handler` block.
fn parse_mime_types(statement: &RawStatement) -> Result<Vec<String>, PluginError> {
    let raw_values = all_quoted_args(statement)?;
    let mut normalized = Vec::with_capacity(raw_values.len());
    for raw in raw_values {
        let trimmed = raw.trim().to_ascii_lowercase();
        if !trimmed.contains('/') || trimmed.len() > 128 {
            return Err(PluginError::ManifestInvalidValue {
                line: statement.line,
            });
        }
        normalized.push(trimmed);
    }
    Ok(normalized)
}

/// Parses a `permissions "..." ...` statement into typed [`PluginPermission`] values.
fn parse_permissions(statement: &RawStatement) -> Result<Vec<PluginPermission>, PluginError> {
    let raw_values = all_quoted_args(statement)?;
    let mut parsed = Vec::with_capacity(raw_values.len());
    for raw in raw_values {
        let permission =
            PluginPermission::from_str_name(&raw).ok_or(PluginError::ManifestInvalidValue {
                line: statement.line,
            })?;
        if !parsed.contains(&permission) {
            parsed.push(permission);
        }
    }
    Ok(parsed)
}

/// Parses top-level directives and section blocks inside `plugin "<id>" { ... }`.
fn parse_plugin_body(
    cursor: &mut TokenCursor<'_>,
    builder: &mut ManifestBuilder,
) -> Result<(), PluginError> {
    loop {
        cursor.skip_newlines();
        let Some(token) = cursor.peek() else {
            break;
        };
        if token.kind == ManifestTokenKind::RightBrace {
            break;
        }
        parse_plugin_item(cursor, builder)?;
    }
    Ok(())
}

/// Parses one directive or named section block inside a `plugin` body.
fn parse_plugin_item(
    cursor: &mut TokenCursor<'_>,
    builder: &mut ManifestBuilder,
) -> Result<(), PluginError> {
    let (keyword, line) = cursor.expect_bare()?;
    match keyword.as_str() {
        "file_handler" => {
            if builder.file_handlers.len() >= MAX_MANIFEST_FILE_HANDLERS {
                return Err(PluginError::ManifestMaxStatementsExceeded {
                    max_statements: MAX_MANIFEST_FILE_HANDLERS,
                });
            }
            builder
                .file_handlers
                .push(parse_file_handler_block(cursor)?);
            Ok(())
        }
        "sync" => {
            if builder.sync.is_some() {
                return Err(PluginError::ManifestUnexpectedToken { line });
            }
            builder.sync = Some(parse_sync_block(cursor)?);
            Ok(())
        }
        "ui" => {
            if builder.ui.is_some() {
                return Err(PluginError::ManifestUnexpectedToken { line });
            }
            builder.ui = Some(parse_ui_block(cursor)?);
            Ok(())
        }
        "ui_slot" => {
            if builder.ui_slots.len() >= MAX_MANIFEST_UI_SLOTS {
                return Err(PluginError::ManifestMaxStatementsExceeded {
                    max_statements: MAX_MANIFEST_UI_SLOTS,
                });
            }
            builder.ui_slots.push(parse_ui_slot_block(cursor)?);
            Ok(())
        }
        "wasm" => {
            if builder.wasm.is_some() {
                return Err(PluginError::ManifestUnexpectedToken { line });
            }
            builder.wasm = Some(parse_wasm_block(cursor)?);
            Ok(())
        }
        _ => {
            let statement = cursor.read_statement_arguments(keyword, line)?;
            builder.apply_statement(&statement)
        }
    }
}

/// Parses a `priority <u32>` statement argument.
fn parse_priority_arg(statement: &RawStatement) -> Result<u32, PluginError> {
    if statement.arguments.len() != 1 {
        return Err(PluginError::ManifestUnexpectedToken {
            line: statement.line,
        });
    }
    let ManifestTokenKind::Bare(raw_number) = &statement.arguments[0].kind else {
        return Err(PluginError::ManifestInvalidValue {
            line: statement.line,
        });
    };
    raw_number
        .parse::<u32>()
        .map_err(|_| PluginError::ManifestInvalidValue {
            line: statement.line,
        })
}

/// Parses a `sync { ... }` section block.
fn parse_sync_block(cursor: &mut TokenCursor<'_>) -> Result<SyncRuleSpec, PluginError> {
    cursor.expect_left_brace()?;
    let statements = read_section_statements(cursor)?;
    cursor.expect_right_brace()?;

    let mut rules = SyncRuleSpec::default_binary();
    for statement in &statements {
        apply_sync_statement(&mut rules, statement)?;
    }
    Ok(rules)
}

/// Parses a `ui { ... }` section block.
fn parse_ui_block(cursor: &mut TokenCursor<'_>) -> Result<UiSpec, PluginError> {
    cursor.expect_left_brace()?;
    let statements = read_section_statements(cursor)?;
    cursor.expect_right_brace()?;

    let mut entry: Option<String> = None;
    let mut styles: Option<String> = None;
    let mut tag_name: Option<String> = None;

    for statement in &statements {
        match statement.keyword.as_str() {
            "entry" => {
                entry = Some(normalize_plugin_relative_path(&single_quoted_arg(
                    statement,
                )?)?);
            }
            "styles" => {
                styles = Some(normalize_plugin_relative_path(&single_quoted_arg(
                    statement,
                )?)?);
            }
            "tag_name" => {
                tag_name = Some(single_quoted_arg(statement)?);
            }
            _ => {
                return Err(PluginError::ManifestUnexpectedToken {
                    line: statement.line,
                });
            }
        }
    }

    let resolved_entry = entry.ok_or(PluginError::ManifestMissingField { field: "entry" })?;
    if let Some(tag) = &tag_name {
        if !is_valid_custom_element_tag(tag) {
            return Err(PluginError::ManifestInvalidValue { line: 1 });
        }
    }

    Ok(UiSpec {
        entry: resolved_entry,
        styles,
        tag_name,
    })
}

/// Parses a `ui_slot "<slot_id>" { ... }` section block.
fn parse_ui_slot_block(cursor: &mut TokenCursor<'_>) -> Result<UiSlotSpec, PluginError> {
    let (slot_id, id_line) = cursor.expect_quoted()?;
    if !is_valid_plugin_identifier(&slot_id) {
        return Err(PluginError::ManifestInvalidValue { line: id_line });
    }
    cursor.expect_left_brace()?;
    let statements = read_section_statements(cursor)?;
    cursor.expect_right_brace()?;

    let mut accumulator = UiSlotAccumulator::new();
    for statement in &statements {
        apply_ui_slot_statement(&mut accumulator, statement)?;
    }

    let region = accumulator
        .region
        .ok_or(PluginError::ManifestMissingField { field: "region" })?;
    let title = accumulator
        .title
        .ok_or(PluginError::ManifestMissingField { field: "title" })?;

    Ok(UiSlotSpec {
        align: accumulator.align,
        default: accumulator.default,
        icon: accumulator.icon,
        id: slot_id,
        order: accumulator.order,
        region,
        tabs: accumulator.tabs,
        tag_name: accumulator.tag_name,
        title,
    })
}

/// Parses a `wasm { ... }` section block.
fn parse_wasm_block(cursor: &mut TokenCursor<'_>) -> Result<WasmSpec, PluginError> {
    cursor.expect_left_brace()?;
    let statements = read_section_statements(cursor)?;
    cursor.expect_right_brace()?;

    let mut commands = Vec::new();
    let mut hooks = Vec::new();
    let mut mode: Option<WasmDependencyMode> = None;
    let mut path: Option<String> = None;

    for statement in &statements {
        match statement.keyword.as_str() {
            "commands" => {
                commands = parse_wasm_commands(statement)?;
            }
            "hooks" => {
                hooks = parse_wasm_hooks(statement)?;
            }
            "mode" => {
                let raw = single_quoted_arg(statement)?;
                mode = Some(WasmDependencyMode::from_str_name(&raw).ok_or(
                    PluginError::ManifestInvalidValue {
                        line: statement.line,
                    },
                )?);
            }
            "path" => {
                path = Some(normalize_plugin_relative_path(&single_quoted_arg(
                    statement,
                )?)?);
            }
            _ => {
                return Err(PluginError::ManifestUnexpectedToken {
                    line: statement.line,
                });
            }
        }
    }

    let resolved_path = path.ok_or(PluginError::ManifestMissingField { field: "path" })?;
    let resolved_mode = mode.ok_or(PluginError::ManifestMissingField { field: "wasm.mode" })?;
    Ok(WasmSpec {
        commands,
        hooks,
        mode: resolved_mode,
        path: resolved_path,
    })
}

/// Parses declared WASM command identifiers.
fn parse_wasm_commands(statement: &RawStatement) -> Result<Vec<String>, PluginError> {
    let raw_values = all_quoted_args(statement)?;
    let mut commands = Vec::with_capacity(raw_values.len());
    for raw in raw_values {
        if !is_valid_plugin_identifier(&raw) {
            return Err(PluginError::ManifestInvalidValue {
                line: statement.line,
            });
        }
        if !commands.contains(&raw) {
            commands.push(raw);
        }
    }
    Ok(commands)
}

/// Parses declared WASM sync hook names.
fn parse_wasm_hooks(statement: &RawStatement) -> Result<Vec<SyncHookKind>, PluginError> {
    let raw_values = all_quoted_args(statement)?;
    let mut hooks = Vec::with_capacity(raw_values.len());
    for raw in raw_values {
        let hook = SyncHookKind::from_str_name(&raw).ok_or(PluginError::ManifestInvalidValue {
            line: statement.line,
        })?;
        if !hooks.contains(&hook) {
            hooks.push(hook);
        }
    }
    Ok(hooks)
}

/// Reads statements inside a nested manifest block enforcing [`MAX_MANIFEST_STATEMENTS`].
fn read_section_statements(cursor: &mut TokenCursor<'_>) -> Result<Vec<RawStatement>, PluginError> {
    let mut statements = Vec::new();
    loop {
        cursor.skip_newlines();
        let Some(token) = cursor.peek() else {
            break;
        };
        if token.kind == ManifestTokenKind::RightBrace {
            break;
        }
        if token.kind == ManifestTokenKind::LeftBrace {
            return Err(PluginError::ManifestMaxDepthExceeded {
                max_depth: MAX_MANIFEST_DEPTH,
            });
        }
        if statements.len() >= MAX_MANIFEST_STATEMENTS {
            return Err(PluginError::ManifestMaxStatementsExceeded {
                max_statements: MAX_MANIFEST_STATEMENTS,
            });
        }
        let (keyword, line) = cursor.expect_bare()?;
        let statement = cursor.read_statement_arguments(keyword, line)?;
        statements.push(statement);
    }
    Ok(statements)
}

/// Extracts exactly one quoted string argument from `statement`.
fn single_quoted_arg(statement: &RawStatement) -> Result<String, PluginError> {
    if statement.arguments.len() != 1 {
        return Err(PluginError::ManifestUnexpectedToken {
            line: statement.line,
        });
    }
    match &statement.arguments[0].kind {
        ManifestTokenKind::Quoted(value) => Ok(value.clone()),
        ManifestTokenKind::Bare(_)
        | ManifestTokenKind::LeftBrace
        | ManifestTokenKind::Newline
        | ManifestTokenKind::RightBrace => Err(PluginError::ManifestUnexpectedToken {
            line: statement.line,
        }),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const FULL_MANIFEST_WITH_WASM: &str = r#"
# Core PDF plugin manifest
plugin "pdf" {
    name "PDF viewer"
    version "0.1.0"
    description "Displays PDF documents with optional WASM metadata inspection."
    origin "core"
    permissions "file:read" "sync:rules" "wasm:execute"

    file_handler {
        extensions ".pdf"
        mime_types "application/pdf"
        priority 100
        mode "view"
    }

    ui {
        entry "ui/pdf-viewer.js"
        tag_name "stratomicon-pdf-viewer"
        styles "ui/pdf-viewer.css"
    }

    wasm {
        path "./pdf_inspector.wasm"
        mode "optional"
        commands "inspect_pdf"
        hooks "on_file_read"
    }

    sync {
        strategy "binary_atomic"
        on_conflict "keep_both"
        watch_external_changes "reload"
        memory_authority "disk_first"
    }
}
"#;

    const MANIFEST_WITHOUT_WASM: &str = r#"
plugin "csv-rules" {
    name "CSV sync rules"
    version "1.0.0"
    permissions "file:read" "sync:rules"

    file_handler {
        extensions "csv" ".tsv"
        priority 80
        mode "edit"
    }

    sync {
        strategy "text_line_merge"
        on_conflict "local_wins"
        watch_external_changes "prompt"
        memory_authority "memory_first"
    }
}
"#;

    #[test]
    fn parser_parses_manifest_with_and_without_wasm_block() {
        let with_wasm =
            parse_plugin_manifest(FULL_MANIFEST_WITH_WASM).expect("manifest with WASM must parse");
        assert_eq!(with_wasm.id, "pdf");
        assert_eq!(with_wasm.name, "PDF viewer");
        assert_eq!(with_wasm.version, "0.1.0");
        assert_eq!(with_wasm.origin, Some(PluginOrigin::Core));
        assert_eq!(
            with_wasm.permissions,
            vec![
                PluginPermission::FileRead,
                PluginPermission::SyncRules,
                PluginPermission::WasmExecute
            ]
        );
        assert_eq!(with_wasm.file_handlers.len(), 1);
        assert_eq!(with_wasm.file_handlers[0].extensions, vec![".pdf"]);
        assert_eq!(
            with_wasm.file_handlers[0].mime_types,
            vec!["application/pdf"]
        );
        assert_eq!(with_wasm.file_handlers[0].priority, 100);
        assert_eq!(with_wasm.file_handlers[0].mode, FileHandlerMode::View);

        let ui = with_wasm.ui.expect("ui spec must be present");
        assert_eq!(ui.entry, "ui/pdf-viewer.js");
        assert_eq!(ui.tag_name.as_deref(), Some("stratomicon-pdf-viewer"));
        assert_eq!(ui.styles.as_deref(), Some("ui/pdf-viewer.css"));

        let wasm = with_wasm.wasm.expect("wasm spec must be present");
        assert_eq!(wasm.path, "pdf_inspector.wasm");
        assert_eq!(wasm.commands, vec!["inspect_pdf"]);
        assert_eq!(wasm.hooks, vec![SyncHookKind::OnFileRead]);

        let sync = with_wasm.sync.expect("sync spec must be present");
        assert_eq!(sync.strategy, SyncStrategy::BinaryAtomic);
        assert_eq!(sync.on_conflict, ConflictResolutionPolicy::KeepBoth);
        assert_eq!(sync.watch_external_changes, ExternalChangePolicy::Reload);
        assert_eq!(sync.memory_authority, MemoryAuthority::DiskFirst);

        let without_wasm =
            parse_plugin_manifest(MANIFEST_WITHOUT_WASM).expect("manifest without WASM must parse");
        assert_eq!(without_wasm.id, "csv-rules");
        assert!(without_wasm.ui.is_none());
        assert!(without_wasm.wasm.is_none());
        assert_eq!(
            without_wasm.file_handlers[0].extensions,
            vec![".csv", ".tsv"]
        );
        assert_eq!(without_wasm.file_handlers[0].mode, FileHandlerMode::Edit);
    }

    #[test]
    fn parser_rejects_semicolons_traversal_paths_invalid_tags_missing_fields_and_deep_nesting() {
        let with_semicolon = "plugin \"semi\" {\n    name \"Semi\";\n    version \"0.1.0\"\n}\n";
        assert!(matches!(
            parse_plugin_manifest(with_semicolon),
            Err(PluginError::ManifestUnexpectedToken { line: 2 })
        ));

        let traversal = r#"
plugin "bad" {
    name "Bad"
    version "0.1.0"
    wasm {
        path "../escape.wasm"
    }
}
"#;
        assert!(matches!(
            parse_plugin_manifest(traversal),
            Err(PluginError::InvalidRelativePath)
        ));

        let invalid_tag = r#"
plugin "bad-tag" {
    name "Bad Tag"
    version "0.1.0"
    ui {
        entry "ui/view.js"
        tag_name "div"
    }
}
"#;
        assert!(matches!(
            parse_plugin_manifest(invalid_tag),
            Err(PluginError::ManifestInvalidValue { .. })
        ));

        let missing_version = "plugin \"missing\" { name \"Missing\" }";
        assert!(matches!(
            parse_plugin_manifest(missing_version),
            Err(PluginError::ManifestMissingField { field: "version" })
        ));

        let nested = r#"
plugin "deep" {
    name "Deep"
    version "0.1.0"
    sync {
        nested {
            strategy "ignore"
        }
    }
}
"#;
        assert!(matches!(
            parse_plugin_manifest(nested),
            Err(PluginError::ManifestMaxDepthExceeded { max_depth: 2 })
        ));

        assert_eq!(
            normalize_plugin_relative_path("./pdf_inspector.wasm").ok(),
            Some("pdf_inspector.wasm".into())
        );
        for unsafe_path in [
            "",
            "/etc/passwd",
            "..\\escape.wasm",
            "ui/../secret.js",
            "ui/./dot.js",
            ".hidden/mod.wasm",
            "C:/plugin/mod.wasm",
            "ui/bad\0.js",
            "ui/bad\u{0085}.js",
            "ui/bad\u{202E}.js",
        ] {
            assert!(
                matches!(
                    normalize_plugin_relative_path(unsafe_path),
                    Err(PluginError::InvalidRelativePath)
                ),
                "expected rejection for `{unsafe_path:?}`"
            );
        }
    }

    #[test]
    fn parser_rejects_duplicate_singleton_sections() {
        for duplicate_manifest in [
            r#"
plugin "dup-ui" {
    name "Dup UI"
    version "0.1.0"
    ui { entry "ui/a.js" }
    ui { entry "ui/b.js" }
}
"#,
            r#"
plugin "dup-sync" {
    name "Dup Sync"
    version "0.1.0"
    sync { strategy "ignore" }
    sync { strategy "binary_atomic" }
}
"#,
            r#"
plugin "dup-wasm" {
    name "Dup WASM"
    version "0.1.0"
    wasm { path "a.wasm" mode "optional" }
    wasm { path "b.wasm" mode "optional" }
}
"#,
        ] {
            assert!(
                matches!(
                    parse_plugin_manifest(duplicate_manifest),
                    Err(PluginError::ManifestUnexpectedToken { .. })
                ),
                "duplicate singleton block must be rejected"
            );
        }
    }
}
