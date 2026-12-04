// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Single-pass parser converting `.nom` source text into [`NomDocument`].

use crate::error::CoreError;
use crate::model::{
    BlockPayload, CalloutTone, ChecklistItem, CustomBlockEntry, DocumentKind, NomBlock,
    NomDocument, PropertyEntry, QueryBlock, DEFAULT_QUERY_LIMIT, MAX_BLOCKS_PER_DOCUMENT,
    MAX_HEADING_LEVEL, MAX_QUERY_LIMIT, MAX_STATEMENTS_PER_BLOCK, MIN_HEADING_LEVEL,
};
use crate::nom_lexer::{tokenize_nom, Token, TokenKind};

/// Maximum permitted arguments per statement inside a `.nom` document or block.
pub const MAX_ARGS_PER_STATEMENT: usize = 32;

/// Maximum permitted brace nesting depth (`document` containing `block`).
pub const MAX_BLOCK_DEPTH: usize = 2;

/// Parsed raw directive statement inside a document or block.
struct RawStatement {
    arguments: Vec<Token>,
    keyword: String,
    line: usize,
}

/// Cursor walking a slice of lexed `.nom` tokens in a single pass.
struct TokenCursor<'a> {
    position: usize,
    tokens: &'a [Token],
}

impl<'a> TokenCursor<'a> {
    /// Creates a new cursor positioned at index zero.
    const fn new(tokens: &'a [Token]) -> Self {
        Self {
            position: 0,
            tokens,
        }
    }

    /// Consumes one argument or terminator token inside a directive statement.
    fn consume_statement_token(
        &mut self,
        token: &Token,
        arguments: &mut Vec<Token>,
    ) -> Result<bool, CoreError> {
        match token.kind {
            TokenKind::Bare(_) | TokenKind::Quoted(_) => {
                if arguments.len() >= MAX_ARGS_PER_STATEMENT {
                    return Err(CoreError::NomMaxArgsExceeded {
                        max_arguments: MAX_ARGS_PER_STATEMENT,
                    });
                }
                arguments.push(token.clone());
                self.position += 1;
                Ok(true)
            }
            TokenKind::LeftBrace => Err(CoreError::NomMaxDepthExceeded {
                max_depth: MAX_BLOCK_DEPTH,
            }),
            TokenKind::Newline => {
                self.position += 1;
                Ok(false)
            }
            TokenKind::RightBrace => Ok(false),
        }
    }

    /// Consumes the next token expecting a bare keyword or identifier.
    fn expect_bare(&mut self) -> Result<(String, usize), CoreError> {
        let token = self.next_required()?;
        match &token.kind {
            TokenKind::Bare(value) => Ok((value.clone(), token.line)),
            TokenKind::LeftBrace
            | TokenKind::Newline
            | TokenKind::Quoted(_)
            | TokenKind::RightBrace => Err(CoreError::NomUnexpectedToken { line: token.line }),
        }
    }

    /// Consumes the next token expecting an opening brace `{`.
    fn expect_left_brace(&mut self) -> Result<(), CoreError> {
        let token = self.next_required()?;
        if token.kind == TokenKind::LeftBrace {
            Ok(())
        } else {
            Err(CoreError::NomUnexpectedToken { line: token.line })
        }
    }

    /// Consumes the next token expecting a quoted string literal.
    fn expect_quoted(&mut self) -> Result<(String, usize), CoreError> {
        let token = self.next_required()?;
        match &token.kind {
            TokenKind::Quoted(value) => Ok((value.clone(), token.line)),
            TokenKind::Bare(_)
            | TokenKind::LeftBrace
            | TokenKind::Newline
            | TokenKind::RightBrace => Err(CoreError::NomUnexpectedToken { line: token.line }),
        }
    }

    /// Consumes the next token expecting a closing brace `}`.
    fn expect_right_brace(&mut self) -> Result<(), CoreError> {
        let token = self.next_required()?;
        if token.kind == TokenKind::RightBrace {
            Ok(())
        } else {
            Err(CoreError::NomUnexpectedToken { line: token.line })
        }
    }

    /// Returns the last observed line number or `1` when empty.
    fn last_line(&self) -> usize {
        self.tokens
            .get(self.position.saturating_sub(1))
            .map_or(1, |token| token.line)
    }

    /// Consumes and returns the next token or errors on premature end of input.
    fn next_required(&mut self) -> Result<&'a Token, CoreError> {
        let Some(token) = self.tokens.get(self.position) else {
            return Err(CoreError::NomUnexpectedToken {
                line: self.last_line(),
            });
        };
        self.position += 1;
        Ok(token)
    }

    /// Peeks at the next token without advancing.
    fn peek(&self) -> Option<&'a Token> {
        self.tokens.get(self.position)
    }

    /// Reads all arguments of a directive up to a line break or closing `}`, rejecting nested `{`.
    fn read_statement_arguments(
        &mut self,
        keyword: String,
        line: usize,
    ) -> Result<RawStatement, CoreError> {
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
        Err(CoreError::NomUnexpectedToken { line })
    }

    /// Skips any consecutive line-break tokens at the cursor.
    fn skip_newlines(&mut self) {
        while matches!(self.peek(), Some(token) if token.kind == TokenKind::Newline) {
            self.position += 1;
        }
    }
}

/// Mutable accumulator populated while parsing top-level directives inside `document { ... }`.
struct DocumentBuilder {
    blocks: Vec<NomBlock>,
    id: String,
    kind: Option<DocumentKind>,
    tags: Vec<String>,
    template_id: Option<String>,
}

impl DocumentBuilder {
    /// Creates an empty builder for a document with the given ID.
    const fn new(id: String) -> Self {
        Self {
            blocks: Vec::new(),
            id,
            kind: None,
            tags: Vec::new(),
            template_id: None,
        }
    }

    /// Applies one top-level document directive statement.
    fn apply_statement(&mut self, statement: &RawStatement) -> Result<(), CoreError> {
        match statement.keyword.as_str() {
            "kind" => {
                let raw_kind = single_quoted_arg(statement)?;
                let parsed =
                    DocumentKind::from_str_name(&raw_kind).ok_or(CoreError::NomInvalidValue {
                        line: statement.line,
                    })?;
                self.kind = Some(parsed);
                Ok(())
            }
            "tags" => {
                self.tags = all_quoted_args(statement)?;
                Ok(())
            }
            "template" => {
                self.template_id = Some(single_quoted_arg(statement)?);
                Ok(())
            }
            "title" => {
                // Accept and ignore legacy `title "..."` directives for backward compatibility.
                let _ = single_quoted_arg(statement)?;
                Ok(())
            }
            _ => Err(CoreError::NomUnexpectedToken {
                line: statement.line,
            }),
        }
    }

    /// Finalizes and validates the parsed [`NomDocument`].
    fn build(self) -> Result<NomDocument, CoreError> {
        let kind = self
            .kind
            .ok_or(CoreError::NomMissingField { field: "kind" })?;

        let document = NomDocument {
            blocks: self.blocks,
            id: self.id,
            kind,
            tags: self.tags,
            template_id: self.template_id,
        };
        document.validate()?;
        Ok(document)
    }
}

/// Mutable accumulator populated while parsing directives inside a `heading` block.
struct HeadingBuilder {
    continuous: bool,
    level: Option<u8>,
    numbered: bool,
    text: Option<String>,
}

impl HeadingBuilder {
    /// Creates an empty heading builder with spec defaults (`numbered = false`, `continuous = true`).
    const fn new() -> Self {
        Self {
            continuous: true,
            level: None,
            numbered: false,
            text: None,
        }
    }

    /// Applies one directive statement to this heading block under construction.
    fn apply_statement(&mut self, statement: &RawStatement) -> Result<(), CoreError> {
        match statement.keyword.as_str() {
            "continuous" => {
                self.continuous = parse_bool_arg(statement)?;
                Ok(())
            }
            "level" => {
                self.level = Some(parse_heading_level_arg(statement)?);
                Ok(())
            }
            "numbered" => {
                self.numbered = parse_bool_arg(statement)?;
                Ok(())
            }
            "text" => {
                self.text = Some(single_quoted_arg(statement)?);
                Ok(())
            }
            _ => Err(CoreError::NomUnexpectedToken {
                line: statement.line,
            }),
        }
    }

    /// Finalizes the heading block payload ensuring required `level` and `text` directives exist.
    fn build(self) -> Result<BlockPayload, CoreError> {
        let level = self
            .level
            .ok_or(CoreError::NomMissingField { field: "level" })?;
        let text = self
            .text
            .ok_or(CoreError::NomMissingField { field: "text" })?;
        Ok(BlockPayload::Heading {
            continuous: self.continuous,
            level,
            numbered: self.numbered,
            text,
        })
    }
}

/// Parses a complete `.nom` plain-text document into a validated [`NomDocument`].
///
/// # Errors
///
/// Returns [`CoreError`] when lexical scanning, grammar rules, bounds, or
/// document invariants fail.
pub fn parse_nom_document(source: &str) -> Result<NomDocument, CoreError> {
    let tokens = tokenize_nom(source)?;
    let mut cursor = TokenCursor::new(&tokens);

    let (keyword, line) = cursor.expect_bare()?;
    if keyword != "document" {
        return Err(CoreError::NomUnexpectedToken { line });
    }
    let (document_id, _) = cursor.expect_quoted()?;
    cursor.expect_left_brace()?;

    let mut builder = DocumentBuilder::new(document_id);
    parse_document_body(&mut cursor, &mut builder)?;
    cursor.expect_right_brace()?;
    cursor.skip_newlines();

    if let Some(trailing) = cursor.peek() {
        return Err(CoreError::NomUnexpectedToken {
            line: trailing.line,
        });
    }

    builder.build()
}

/// Extracts all arguments of a statement as quoted strings.
fn all_quoted_args(statement: &RawStatement) -> Result<Vec<String>, CoreError> {
    let mut values = Vec::with_capacity(statement.arguments.len());
    for token in &statement.arguments {
        match &token.kind {
            TokenKind::Quoted(value) => values.push(value.clone()),
            TokenKind::Bare(_)
            | TokenKind::LeftBrace
            | TokenKind::Newline
            | TokenKind::RightBrace => {
                return Err(CoreError::NomUnexpectedToken { line: token.line });
            }
        }
    }
    Ok(values)
}

/// Extracts all arguments of a statement as string representations (quoted or bare).
fn all_string_args(statement: &RawStatement) -> Result<Vec<String>, CoreError> {
    let mut values = Vec::with_capacity(statement.arguments.len());
    for token in &statement.arguments {
        match &token.kind {
            TokenKind::Bare(value) | TokenKind::Quoted(value) => values.push(value.clone()),
            TokenKind::LeftBrace | TokenKind::Newline | TokenKind::RightBrace => {
                return Err(CoreError::NomUnexpectedToken { line: token.line });
            }
        }
    }
    Ok(values)
}

/// Applies one directive statement to a [`QueryBlock`] under construction.
fn apply_query_statement(
    query: &mut QueryBlock,
    statement: &RawStatement,
) -> Result<(), CoreError> {
    match statement.keyword.as_str() {
        "filter_kind" => {
            let raw = single_quoted_arg(statement)?;
            query.filter_kind = Some(DocumentKind::from_str_name(&raw).ok_or(
                CoreError::NomInvalidValue {
                    line: statement.line,
                },
            )?);
            Ok(())
        }
        "filter_property" => {
            let (key, value) = two_quoted_args(statement)?;
            query.filter_property_key = Some(key);
            query.filter_property_value = Some(value);
            Ok(())
        }
        "filter_tag" => {
            query.filter_tag = Some(single_quoted_arg(statement)?);
            Ok(())
        }
        "filter_template" => {
            query.filter_template = Some(single_quoted_arg(statement)?);
            Ok(())
        }
        "heading" => {
            query.heading = single_quoted_arg(statement)?;
            Ok(())
        }
        "limit" => {
            query.limit = parse_limit_arg(statement)?;
            Ok(())
        }
        _ => Err(CoreError::NomUnexpectedToken {
            line: statement.line,
        }),
    }
}

/// Parses a single `block "<id>" <type> { ... }` construct.
fn parse_block(cursor: &mut TokenCursor<'_>) -> Result<NomBlock, CoreError> {
    let (block_id, _) = cursor.expect_quoted()?;
    let (block_type, _) = cursor.expect_bare()?;
    cursor.expect_left_brace()?;

    let statements = read_block_statements(cursor)?;
    cursor.expect_right_brace()?;

    let payload = build_block_payload(&block_type, statements)?;
    Ok(NomBlock {
        id: block_id,
        payload,
    })
}

/// Converts raw block statements into a typed [`BlockPayload`].
fn build_block_payload(
    block_type: &str,
    statements: Vec<RawStatement>,
) -> Result<BlockPayload, CoreError> {
    match block_type {
        "callout" => build_callout_payload(statements),
        "checklist" => build_checklist_payload(statements),
        "heading" => build_heading_payload(&statements),
        "properties" => build_properties_payload(statements),
        "query" => build_query_payload(&statements),
        "text" => build_text_payload(statements),
        _ => build_custom_payload(block_type, statements),
    }
}

/// Builds a `callout` block payload from its parsed statements.
fn build_callout_payload(statements: Vec<RawStatement>) -> Result<BlockPayload, CoreError> {
    let mut body = String::new();
    let mut heading = String::new();
    let mut tone = CalloutTone::Info;

    for statement in statements {
        match statement.keyword.as_str() {
            "body" => body = single_quoted_arg(&statement)?,
            "heading" => heading = single_quoted_arg(&statement)?,
            "tone" => {
                let raw_tone = single_quoted_arg(&statement)?;
                tone = CalloutTone::from_str_name(&raw_tone).ok_or(CoreError::NomInvalidValue {
                    line: statement.line,
                })?;
            }
            _ => {
                return Err(CoreError::NomUnexpectedToken {
                    line: statement.line,
                });
            }
        }
    }

    Ok(BlockPayload::Callout {
        body,
        heading,
        tone,
    })
}

/// Builds a `checklist` block payload from its parsed statements.
fn build_checklist_payload(statements: Vec<RawStatement>) -> Result<BlockPayload, CoreError> {
    let mut items = Vec::with_capacity(statements.len());
    for statement in statements {
        items.push(parse_checklist_item(&statement)?);
    }
    Ok(BlockPayload::Checklist { items })
}

/// Builds a lossless custom block payload for unrecognized block types.
fn build_custom_payload(
    block_type: &str,
    statements: Vec<RawStatement>,
) -> Result<BlockPayload, CoreError> {
    let mut entries = Vec::with_capacity(statements.len());
    for statement in statements {
        let arguments = all_string_args(&statement)?;
        entries.push(CustomBlockEntry {
            arguments,
            keyword: statement.keyword,
        });
    }
    Ok(BlockPayload::Custom {
        block_type: block_type.to_owned(),
        entries,
    })
}

/// Builds a `heading` block payload from its parsed statements.
fn build_heading_payload(statements: &[RawStatement]) -> Result<BlockPayload, CoreError> {
    let mut builder = HeadingBuilder::new();
    for statement in statements {
        builder.apply_statement(statement)?;
    }
    builder.build()
}

/// Builds a `properties` block payload from its parsed statements.
fn build_properties_payload(statements: Vec<RawStatement>) -> Result<BlockPayload, CoreError> {
    let mut entries = Vec::with_capacity(statements.len());
    for statement in statements {
        let value = single_quoted_arg(&statement)?;
        entries.push(PropertyEntry {
            key: statement.keyword,
            value,
        });
    }
    Ok(BlockPayload::Properties { entries })
}

/// Builds a `query` block payload from its parsed statements.
fn build_query_payload(statements: &[RawStatement]) -> Result<BlockPayload, CoreError> {
    let mut query = QueryBlock {
        filter_kind: None,
        filter_property_key: None,
        filter_property_value: None,
        filter_tag: None,
        filter_template: None,
        heading: String::new(),
        limit: DEFAULT_QUERY_LIMIT,
    };

    for statement in statements {
        apply_query_statement(&mut query, statement)?;
    }

    Ok(BlockPayload::Query(query))
}

/// Builds a `text` block payload from its parsed statements.
fn build_text_payload(statements: Vec<RawStatement>) -> Result<BlockPayload, CoreError> {
    let mut body = String::new();
    for statement in statements {
        if statement.keyword != "body" {
            return Err(CoreError::NomUnexpectedToken {
                line: statement.line,
            });
        }
        body = single_quoted_arg(&statement)?;
    }
    Ok(BlockPayload::Text { body })
}

/// Parses a single bare boolean (`true` or `false`) directive argument.
fn parse_bool_arg(statement: &RawStatement) -> Result<bool, CoreError> {
    if statement.arguments.len() != 1 {
        return Err(CoreError::NomUnexpectedToken {
            line: statement.line,
        });
    }
    match &statement.arguments[0].kind {
        TokenKind::Bare(flag) if flag == "true" => Ok(true),
        TokenKind::Bare(flag) if flag == "false" => Ok(false),
        TokenKind::Bare(_)
        | TokenKind::LeftBrace
        | TokenKind::Newline
        | TokenKind::Quoted(_)
        | TokenKind::RightBrace => Err(CoreError::NomInvalidValue {
            line: statement.line,
        }),
    }
}

/// Parses a single `item <true|false> "<text>"` statement.
fn parse_checklist_item(statement: &RawStatement) -> Result<ChecklistItem, CoreError> {
    if statement.keyword != "item" || statement.arguments.len() != 2 {
        return Err(CoreError::NomUnexpectedToken {
            line: statement.line,
        });
    }

    let done = match &statement.arguments[0].kind {
        TokenKind::Bare(flag) if flag == "true" => true,
        TokenKind::Bare(flag) if flag == "false" => false,
        TokenKind::Bare(_)
        | TokenKind::LeftBrace
        | TokenKind::Newline
        | TokenKind::Quoted(_)
        | TokenKind::RightBrace => {
            return Err(CoreError::NomInvalidValue {
                line: statement.line,
            });
        }
    };

    let text = match &statement.arguments[1].kind {
        TokenKind::Quoted(value) => value.clone(),
        TokenKind::Bare(_) | TokenKind::LeftBrace | TokenKind::Newline | TokenKind::RightBrace => {
            return Err(CoreError::NomUnexpectedToken {
                line: statement.line,
            });
        }
    };

    Ok(ChecklistItem { done, text })
}

/// Parses top-level directives and blocks inside a `document { ... }` body.
fn parse_document_body(
    cursor: &mut TokenCursor<'_>,
    builder: &mut DocumentBuilder,
) -> Result<(), CoreError> {
    loop {
        cursor.skip_newlines();
        let Some(token) = cursor.peek() else {
            break;
        };
        if token.kind == TokenKind::RightBrace {
            break;
        }
        parse_document_item(cursor, builder)?;
    }
    Ok(())
}

/// Parses one directive or building block inside a `document` body.
fn parse_document_item(
    cursor: &mut TokenCursor<'_>,
    builder: &mut DocumentBuilder,
) -> Result<(), CoreError> {
    let (keyword, line) = cursor.expect_bare()?;
    if keyword == "block" {
        if builder.blocks.len() >= MAX_BLOCKS_PER_DOCUMENT {
            return Err(CoreError::NomMaxBlocksExceeded {
                max_blocks: MAX_BLOCKS_PER_DOCUMENT,
            });
        }
        let block = parse_block(cursor)?;
        builder.blocks.push(block);
        return Ok(());
    }

    let statement = cursor.read_statement_arguments(keyword, line)?;
    builder.apply_statement(&statement)
}

/// Parses a `level <1..=6>` directive argument for a `heading` building block.
fn parse_heading_level_arg(statement: &RawStatement) -> Result<u8, CoreError> {
    if statement.arguments.len() != 1 {
        return Err(CoreError::NomUnexpectedToken {
            line: statement.line,
        });
    }
    let TokenKind::Bare(raw_level) = &statement.arguments[0].kind else {
        return Err(CoreError::NomInvalidHeadingLevel {
            line: statement.line,
        });
    };
    let parsed = raw_level
        .parse::<u8>()
        .map_err(|_| CoreError::NomInvalidHeadingLevel {
            line: statement.line,
        })?;
    if !(MIN_HEADING_LEVEL..=MAX_HEADING_LEVEL).contains(&parsed) {
        return Err(CoreError::NomInvalidHeadingLevel {
            line: statement.line,
        });
    }
    Ok(parsed)
}

/// Parses a `limit <1..=200>` statement argument.
fn parse_limit_arg(statement: &RawStatement) -> Result<u32, CoreError> {
    if statement.arguments.len() != 1 {
        return Err(CoreError::NomUnexpectedToken {
            line: statement.line,
        });
    }
    let TokenKind::Bare(raw_number) = &statement.arguments[0].kind else {
        return Err(CoreError::NomInvalidValue {
            line: statement.line,
        });
    };
    let parsed = raw_number
        .parse::<u32>()
        .map_err(|_| CoreError::NomInvalidValue {
            line: statement.line,
        })?;
    if parsed == 0 || parsed > MAX_QUERY_LIMIT {
        return Err(CoreError::NomInvalidValue {
            line: statement.line,
        });
    }
    Ok(parsed)
}

/// Reads all statements inside a `block { ... }` body enforcing [`MAX_STATEMENTS_PER_BLOCK`].
fn read_block_statements(cursor: &mut TokenCursor<'_>) -> Result<Vec<RawStatement>, CoreError> {
    let mut statements = Vec::new();
    loop {
        cursor.skip_newlines();
        let Some(token) = cursor.peek() else {
            break;
        };
        if token.kind == TokenKind::RightBrace {
            break;
        }
        if token.kind == TokenKind::LeftBrace {
            return Err(CoreError::NomMaxDepthExceeded {
                max_depth: MAX_BLOCK_DEPTH,
            });
        }
        if statements.len() >= MAX_STATEMENTS_PER_BLOCK {
            return Err(CoreError::NomMaxStatementsExceeded {
                max_statements: MAX_STATEMENTS_PER_BLOCK,
            });
        }
        let (keyword, line) = cursor.expect_bare()?;
        let statement = cursor.read_statement_arguments(keyword, line)?;
        statements.push(statement);
    }
    Ok(statements)
}

/// Extracts exactly one quoted string argument from a statement.
fn single_quoted_arg(statement: &RawStatement) -> Result<String, CoreError> {
    if statement.arguments.len() != 1 {
        return Err(CoreError::NomUnexpectedToken {
            line: statement.line,
        });
    }
    match &statement.arguments[0].kind {
        TokenKind::Quoted(value) => Ok(value.clone()),
        TokenKind::Bare(_) | TokenKind::LeftBrace | TokenKind::Newline | TokenKind::RightBrace => {
            Err(CoreError::NomUnexpectedToken {
                line: statement.line,
            })
        }
    }
}

/// Extracts exactly two quoted string arguments from a statement.
fn two_quoted_args(statement: &RawStatement) -> Result<(String, String), CoreError> {
    if statement.arguments.len() != 2 {
        return Err(CoreError::NomUnexpectedToken {
            line: statement.line,
        });
    }
    let first = match &statement.arguments[0].kind {
        TokenKind::Quoted(value) => value.clone(),
        TokenKind::Bare(_) | TokenKind::LeftBrace | TokenKind::Newline | TokenKind::RightBrace => {
            return Err(CoreError::NomUnexpectedToken {
                line: statement.line,
            });
        }
    };
    let second = match &statement.arguments[1].kind {
        TokenKind::Quoted(value) => value.clone(),
        TokenKind::Bare(_) | TokenKind::LeftBrace | TokenKind::Newline | TokenKind::RightBrace => {
            return Err(CoreError::NomUnexpectedToken {
                line: statement.line,
            });
        }
    };
    Ok((first, second))
}

#[cfg(test)]
mod tests {
    use std::fmt::Write;

    use super::*;
    use crate::model::{
        BlockPayload, CalloutTone, ChecklistItem, CustomBlockEntry, DocumentKind, NomBlock,
        PropertyEntry, QueryBlock, MAX_BLOCKS_PER_DOCUMENT, MAX_STATEMENTS_PER_BLOCK,
    };

    const FULL_SAMPLE_NOM: &str = r#"
# Full Draft v0.1 example
document "doc-welcome" {
    kind "note"
    template "tpl-note"
    tags "guide" "core"

    block "blk-props" properties {
        status "active"
        owner "[[doc-owner|Owner]]"
    }

    block "blk-intro" text {
        body "Line one\nLine two with [[doc-tasks]]."
    }

    block "blk-steps" checklist {
        item true "Done step"
        item false "Pending [[doc-tasks]]"
    }

    block "blk-tip" callout {
        tone "warn"
        heading "Heads up"
        body "Use **IDs**, not paths."
    }

    block "blk-query" query {
        heading "Open tasks"
        filter_kind "note"
        filter_template "tpl-task"
        filter_tag "task"
        filter_property "status" "open"
        limit 25
    }

    block "blk-ext" timeline {
        milestone "2026-Q4" "Launch [[doc-tasks]]"
    }
}
"#;

    #[test]
    fn parser_parses_document_header_and_core_blocks() {
        let document = parse_nom_document(FULL_SAMPLE_NOM).expect("valid .nom document must parse");
        assert_eq!(document.id, "doc-welcome");
        assert_eq!(document.kind, DocumentKind::Note);
        assert_eq!(document.template_id.as_deref(), Some("tpl-note"));
        assert_eq!(document.tags, vec!["guide", "core"]);
        assert_eq!(document.blocks.len(), 6);

        assert_eq!(
            document.blocks[0],
            NomBlock {
                id: "blk-props".into(),
                payload: BlockPayload::Properties {
                    entries: vec![
                        PropertyEntry {
                            key: "status".into(),
                            value: "active".into(),
                        },
                        PropertyEntry {
                            key: "owner".into(),
                            value: "[[doc-owner|Owner]]".into(),
                        },
                    ],
                },
            }
        );
        assert_eq!(
            document.blocks[2],
            NomBlock {
                id: "blk-steps".into(),
                payload: BlockPayload::Checklist {
                    items: vec![
                        ChecklistItem {
                            done: true,
                            text: "Done step".into(),
                        },
                        ChecklistItem {
                            done: false,
                            text: "Pending [[doc-tasks]]".into(),
                        },
                    ],
                },
            }
        );
    }

    #[test]
    fn parser_parses_callout_query_and_custom_blocks() {
        let document = parse_nom_document(FULL_SAMPLE_NOM).expect("valid .nom document must parse");
        assert_eq!(
            document.blocks[3],
            NomBlock {
                id: "blk-tip".into(),
                payload: BlockPayload::Callout {
                    body: "Use **IDs**, not paths.".into(),
                    heading: "Heads up".into(),
                    tone: CalloutTone::Warn,
                },
            }
        );
        assert_eq!(
            document.blocks[4],
            NomBlock {
                id: "blk-query".into(),
                payload: BlockPayload::Query(QueryBlock {
                    filter_kind: Some(DocumentKind::Note),
                    filter_property_key: Some("status".into()),
                    filter_property_value: Some("open".into()),
                    filter_tag: Some("task".into()),
                    filter_template: Some("tpl-task".into()),
                    heading: "Open tasks".into(),
                    limit: 25,
                }),
            }
        );
        assert_eq!(
            document.blocks[5],
            NomBlock {
                id: "blk-ext".into(),
                payload: BlockPayload::Custom {
                    block_type: "timeline".into(),
                    entries: vec![CustomBlockEntry {
                        arguments: vec!["2026-Q4".into(), "Launch [[doc-tasks]]".into()],
                        keyword: "milestone".into(),
                    }],
                },
            }
        );
    }

    #[test]
    fn parser_rejects_nested_blocks_missing_fields_and_excess_bounds() {
        let nested = r#"
document "doc-1" {
    kind "note"
    title "Nested"
    block "blk-1" text {
        block "blk-2" text {
            body "nope"
        }
    }
}
"#;
        assert!(matches!(
            parse_nom_document(nested),
            Err(CoreError::NomMaxDepthExceeded { max_depth: 2 })
        ));

        let without_title = "document \"doc-1\" { kind \"note\" }";
        let parsed_minimal = parse_nom_document(without_title)
            .expect("canonical .nom without title directive must parse");
        assert_eq!(parsed_minimal.id, "doc-1");
        assert_eq!(parsed_minimal.kind, DocumentKind::Note);

        let with_legacy_title =
            "document \"doc-1\" {\n    kind \"note\"\n    title \"Legacy Title\"\n}\n";
        let parsed_legacy = parse_nom_document(with_legacy_title)
            .expect("legacy title directive must be accepted and ignored");
        assert_eq!(parsed_legacy, parsed_minimal);

        let malformed_legacy_title =
            "document \"doc-1\" {\n    kind \"note\"\n    title unquoted\n}\n";
        assert!(matches!(
            parse_nom_document(malformed_legacy_title),
            Err(CoreError::NomUnexpectedToken { line: 3 })
        ));

        let missing_kind = "document \"doc-1\" { title \"Hello\" }";
        assert!(matches!(
            parse_nom_document(missing_kind),
            Err(CoreError::NomMissingField { field: "kind" })
        ));

        let mut too_many_blocks = String::from("document \"doc-1\" {\n    kind \"note\"\n");
        for i in 0..=MAX_BLOCKS_PER_DOCUMENT {
            let _ = writeln!(too_many_blocks, "    block \"b-{i}\" text {{ body \"x\" }}");
        }
        too_many_blocks.push('}');
        assert!(matches!(
            parse_nom_document(&too_many_blocks),
            Err(CoreError::NomMaxBlocksExceeded { max_blocks }) if max_blocks == MAX_BLOCKS_PER_DOCUMENT
        ));

        let mut too_many_statements = String::from(
            "document \"doc-1\" {\n    kind \"note\"\n    block \"b-1\" checklist {\n",
        );
        for i in 0..=MAX_STATEMENTS_PER_BLOCK {
            let _ = writeln!(too_many_statements, "        item false \"item {i}\"");
        }
        too_many_statements.push_str("    }\n}");
        assert!(matches!(
            parse_nom_document(&too_many_statements),
            Err(CoreError::NomMaxStatementsExceeded { max_statements }) if max_statements == MAX_STATEMENTS_PER_BLOCK
        ));

        let mut too_many_args = String::from("document \"doc-1\" {\n    kind \"note\"\n    tags");
        for i in 0..=MAX_ARGS_PER_STATEMENT {
            let _ = write!(too_many_args, " \"t{i}\"");
        }
        too_many_args.push_str("\n}");
        assert!(matches!(
            parse_nom_document(&too_many_args),
            Err(CoreError::NomMaxArgsExceeded { max_arguments }) if max_arguments == MAX_ARGS_PER_STATEMENT
        ));
    }

    #[test]
    fn parser_rejects_semicolons_same_line_statements_trailing_garbage_and_delimiter_injection() {
        let with_semicolon = "document \"doc-1\" {\n    kind \"note\";\n}\n";
        assert!(matches!(
            parse_nom_document(with_semicolon),
            Err(CoreError::NomUnexpectedToken { line: 2 })
        ));

        let same_line_directives = "document \"doc-1\" { kind \"note\" template \"tpl-1\" }";
        assert!(matches!(
            parse_nom_document(same_line_directives),
            Err(CoreError::NomUnexpectedToken { line: 1 })
        ));

        let trailing = "document \"doc-1\" {\n    kind \"note\"\n} document \"doc-2\" {}";
        assert!(matches!(
            parse_nom_document(trailing),
            Err(CoreError::NomUnexpectedToken { .. })
        ));

        let single_line_block =
            "document \"doc-1\" {\n    kind \"note\"\n    block \"blk-1\" text { body \"Inline\" }\n}\n";
        let single_parsed = parse_nom_document(single_line_block)
            .expect("single-line block without semicolon must parse");
        assert_eq!(single_parsed.blocks.len(), 1);

        let injected = r#"
document "doc-1" {
    kind "note"
    block "blk-1" text {
        body "Brace } quote \" backslash \\ newline \n end"
    }
}
"#;
        let parsed = parse_nom_document(injected).expect("escaped delimiters must parse safely");
        assert_eq!(
            parsed.blocks[0].payload,
            BlockPayload::Text {
                body: "Brace } quote \" backslash \\ newline \n end".into(),
            }
        );
    }

    #[test]
    fn parser_parses_heading_blocks_and_defaults() {
        let valid_source = r#"
document "doc-headings" {
    kind "note"

    block "blk-h1" heading {
        level 1
        text "Overview **bold** [[doc-ref]]"
        numbered true
        continuous false
    }

    block "blk-h2-default" heading {
        level 2
        text "Default flags"
    }

    block "blk-h6-escaped" heading {
        level 6
        text "Quoted \"text\" } ; # \\ tail"
        numbered false
        continuous false
    }
}
"#;
        let parsed = parse_nom_document(valid_source).expect("valid heading blocks must parse");
        assert_eq!(parsed.blocks.len(), 3);
        assert_eq!(
            parsed.blocks[0],
            NomBlock {
                id: "blk-h1".into(),
                payload: BlockPayload::Heading {
                    continuous: false,
                    level: 1,
                    numbered: true,
                    text: "Overview **bold** [[doc-ref]]".into(),
                },
            }
        );
        assert_eq!(
            parsed.blocks[1],
            NomBlock {
                id: "blk-h2-default".into(),
                payload: BlockPayload::Heading {
                    continuous: true,
                    level: 2,
                    numbered: false,
                    text: "Default flags".into(),
                },
            }
        );
        assert_eq!(
            parsed.blocks[2],
            NomBlock {
                id: "blk-h6-escaped".into(),
                payload: BlockPayload::Heading {
                    continuous: false,
                    level: 6,
                    numbered: false,
                    text: "Quoted \"text\" } ; # \\ tail".into(),
                },
            }
        );
    }

    #[test]
    fn parser_rejects_invalid_heading_levels_missing_fields_and_bad_flags() {
        let invalid_level_cases = [
            "level 0",
            "level 7",
            "level 999",
            "level \"2\"",
            "level two",
        ];
        for level_directive in invalid_level_cases {
            let source = format!(
                "document \"doc-1\" {{\n    kind \"note\"\n    block \"blk-1\" heading {{\n        {level_directive}\n        text \"Heading\"\n    }}\n}}\n"
            );
            assert!(
                matches!(
                    parse_nom_document(&source),
                    Err(CoreError::NomInvalidHeadingLevel { line: 4 })
                ),
                "directive `{level_directive}` must fail with NomInvalidHeadingLevel"
            );
        }

        let missing_level = "document \"doc-1\" {\n    kind \"note\"\n    block \"blk-1\" heading {\n        text \"No level\"\n    }\n}\n";
        assert!(matches!(
            parse_nom_document(missing_level),
            Err(CoreError::NomMissingField { field: "level" })
        ));

        let missing_text = "document \"doc-1\" {\n    kind \"note\"\n    block \"blk-1\" heading {\n        level 2\n    }\n}\n";
        assert!(matches!(
            parse_nom_document(missing_text),
            Err(CoreError::NomMissingField { field: "text" })
        ));

        let invalid_numbered = "document \"doc-1\" {\n    kind \"note\"\n    block \"blk-1\" heading {\n        level 2\n        text \"Bad\"\n        numbered maybe\n    }\n}\n";
        assert!(matches!(
            parse_nom_document(invalid_numbered),
            Err(CoreError::NomInvalidValue { line: 6 })
        ));

        let invalid_continuous = "document \"doc-1\" {\n    kind \"note\"\n    block \"blk-1\" heading {\n        level 2\n        text \"Bad\"\n        continuous \"true\"\n    }\n}\n";
        assert!(matches!(
            parse_nom_document(invalid_continuous),
            Err(CoreError::NomInvalidValue { line: 6 })
        ));

        let unknown_directive = "document \"doc-1\" {\n    kind \"note\"\n    block \"blk-1\" heading {\n        level 2\n        text \"Bad\"\n        extra \"nope\"\n    }\n}\n";
        assert!(matches!(
            parse_nom_document(unknown_directive),
            Err(CoreError::NomUnexpectedToken { line: 6 })
        ));
    }
}
