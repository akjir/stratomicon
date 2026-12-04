// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Single-pass parser converting `.nom` source text into [`NomDocument`] with exact error spans.

use std::collections::HashSet;

use crate::error::CoreError;
use crate::inline::is_valid_identifier;
use crate::model::{
    BlockPayload, CalloutTone, ChecklistItem, CustomBlockEntry, DocumentKind, NomBlock,
    NomDocument, PropertyEntry, QueryBlock, DEFAULT_QUERY_LIMIT, MAX_BLOCKS_PER_DOCUMENT,
    MAX_HEADING_LEVEL, MAX_QUERY_LIMIT, MAX_STATEMENTS_PER_BLOCK, MIN_HEADING_LEVEL,
};
use crate::nom_diagnostic::{build_nom_diagnostic, NomDiagnostic, SourceSpan};
use crate::nom_lexer::{tokenize_nom_with_spans, Token, TokenKind};

/// Maximum permitted arguments per statement inside a `.nom` document or block.
pub const MAX_ARGS_PER_STATEMENT: usize = 32;

/// Maximum permitted brace nesting depth (`document` containing `block`).
pub const MAX_BLOCK_DEPTH: usize = 2;

/// Mutable accumulator populated while parsing top-level directives inside `document { ... }`.
struct DocumentBuilder {
    blocks: Vec<NomBlock>,
    header_span: SourceSpan,
    id: String,
    kind: Option<DocumentKind>,
    seen_block_ids: HashSet<String>,
    tags: Vec<String>,
    template_id: Option<String>,
}

impl DocumentBuilder {
    /// Creates an empty builder for a document with the given validated ID and header span.
    fn new(id: String, header_span: SourceSpan) -> Self {
        Self {
            blocks: Vec::new(),
            header_span,
            id,
            kind: None,
            seen_block_ids: HashSet::new(),
            tags: Vec::new(),
            template_id: None,
        }
    }

    /// Applies one top-level document directive statement.
    fn apply_statement(&mut self, statement: &RawStatement) -> Result<(), ParseError> {
        match statement.keyword.as_str() {
            "kind" => {
                let (raw_kind, arg_span) = single_quoted_arg(statement)?;
                let parsed = DocumentKind::from_str_name(&raw_kind).ok_or(ParseError::new(
                    CoreError::NomInvalidValue {
                        line: statement.line,
                    },
                    arg_span,
                ))?;
                self.kind = Some(parsed);
                Ok(())
            }
            "tags" => {
                self.tags = all_quoted_args(statement)?;
                Ok(())
            }
            "template" => {
                let (template_id, arg_span) = single_quoted_arg(statement)?;
                if !is_valid_identifier(&template_id) {
                    return Err(ParseError::new(CoreError::InvalidIdentifier, arg_span));
                }
                self.template_id = Some(template_id);
                Ok(())
            }
            "title" => {
                // Accept and ignore legacy `title "..."` directives for backward compatibility.
                let _ = single_quoted_arg(statement)?;
                Ok(())
            }
            _ => Err(ParseError::new(
                CoreError::NomUnexpectedToken {
                    line: statement.line,
                },
                statement.span,
            )),
        }
    }

    /// Finalizes and validates the parsed [`NomDocument`].
    fn build(self) -> Result<NomDocument, ParseError> {
        let kind = self.kind.ok_or(ParseError::new(
            CoreError::NomMissingField { field: "kind" },
            self.header_span,
        ))?;

        let document = NomDocument {
            blocks: self.blocks,
            id: self.id,
            kind,
            tags: self.tags,
            template_id: self.template_id,
        };
        document
            .validate()
            .map_err(|error| ParseError::new(error, self.header_span))?;
        Ok(document)
    }
}

/// Mutable accumulator populated while parsing directives inside a `heading` block.
struct HeadingBuilder {
    continuous: bool,
    header_span: SourceSpan,
    level: Option<u8>,
    numbered: bool,
    text: Option<String>,
}

impl HeadingBuilder {
    /// Creates an empty heading builder with spec defaults (`numbered = false`, `continuous = true`).
    const fn new(header_span: SourceSpan) -> Self {
        Self {
            continuous: true,
            header_span,
            level: None,
            numbered: false,
            text: None,
        }
    }

    /// Applies one directive statement to this heading block under construction.
    fn apply_statement(&mut self, statement: &RawStatement) -> Result<(), ParseError> {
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
                let (value, _) = single_quoted_arg(statement)?;
                self.text = Some(value);
                Ok(())
            }
            _ => Err(ParseError::new(
                CoreError::NomUnexpectedToken {
                    line: statement.line,
                },
                statement.span,
            )),
        }
    }

    /// Finalizes the heading block payload ensuring required `level` and `text` directives exist.
    fn build(self) -> Result<BlockPayload, ParseError> {
        let level = self.level.ok_or(ParseError::new(
            CoreError::NomMissingField { field: "level" },
            self.header_span,
        ))?;
        let text = self.text.ok_or(ParseError::new(
            CoreError::NomMissingField { field: "text" },
            self.header_span,
        ))?;
        Ok(BlockPayload::Heading {
            continuous: self.continuous,
            level,
            numbered: self.numbered,
            text,
        })
    }
}

/// Internal parser failure pairing a typed [`CoreError`] with its source byte [`SourceSpan`].
#[derive(Debug)]
struct ParseError {
    error: CoreError,
    span: SourceSpan,
}

impl ParseError {
    /// Creates a new spanned parser error.
    const fn new(error: CoreError, span: SourceSpan) -> Self {
        Self { error, span }
    }
}

/// Parsed raw directive statement inside a document or block.
struct RawStatement {
    arguments: Vec<Token>,
    keyword: String,
    keyword_span: SourceSpan,
    line: usize,
    span: SourceSpan,
}

/// Cursor walking a slice of lexed `.nom` tokens in a single pass.
struct TokenCursor<'a> {
    position: usize,
    source_len: usize,
    tokens: &'a [Token],
}

impl<'a> TokenCursor<'a> {
    /// Creates a new cursor positioned at index zero.
    const fn new(tokens: &'a [Token], source_len: usize) -> Self {
        Self {
            position: 0,
            source_len,
            tokens,
        }
    }

    /// Consumes one argument or terminator token inside a directive statement.
    fn consume_statement_token(
        &mut self,
        token: &Token,
        arguments: &mut Vec<Token>,
    ) -> Result<bool, ParseError> {
        match token.kind {
            TokenKind::Bare(_) | TokenKind::Quoted(_) => {
                if arguments.len() >= MAX_ARGS_PER_STATEMENT {
                    return Err(ParseError::new(
                        CoreError::NomMaxArgsExceeded {
                            max_arguments: MAX_ARGS_PER_STATEMENT,
                        },
                        token.span,
                    ));
                }
                arguments.push(token.clone());
                self.position += 1;
                Ok(true)
            }
            TokenKind::LeftBrace => Err(ParseError::new(
                CoreError::NomMaxDepthExceeded {
                    max_depth: MAX_BLOCK_DEPTH,
                },
                token.span,
            )),
            TokenKind::Newline => {
                self.position += 1;
                Ok(false)
            }
            TokenKind::RightBrace => Ok(false),
        }
    }

    /// Consumes the next token expecting a bare keyword or identifier.
    fn expect_bare(&mut self) -> Result<(String, usize, SourceSpan), ParseError> {
        let token = self.next_required()?;
        match &token.kind {
            TokenKind::Bare(value) => Ok((value.clone(), token.line, token.span)),
            TokenKind::LeftBrace
            | TokenKind::Newline
            | TokenKind::Quoted(_)
            | TokenKind::RightBrace => Err(ParseError::new(
                CoreError::NomUnexpectedToken { line: token.line },
                token.span,
            )),
        }
    }

    /// Consumes the next token expecting an opening brace `{`.
    fn expect_left_brace(&mut self) -> Result<SourceSpan, ParseError> {
        let token = self.next_required()?;
        if token.kind == TokenKind::LeftBrace {
            Ok(token.span)
        } else {
            Err(ParseError::new(
                CoreError::NomUnexpectedToken { line: token.line },
                token.span,
            ))
        }
    }

    /// Consumes the next token expecting a quoted string literal.
    fn expect_quoted(&mut self) -> Result<(String, usize, SourceSpan), ParseError> {
        let token = self.next_required()?;
        match &token.kind {
            TokenKind::Quoted(value) => Ok((value.clone(), token.line, token.span)),
            TokenKind::Bare(_)
            | TokenKind::LeftBrace
            | TokenKind::Newline
            | TokenKind::RightBrace => Err(ParseError::new(
                CoreError::NomUnexpectedToken { line: token.line },
                token.span,
            )),
        }
    }

    /// Consumes the next token expecting a closing brace `}`.
    fn expect_right_brace(&mut self) -> Result<SourceSpan, ParseError> {
        let token = self.next_required()?;
        if token.kind == TokenKind::RightBrace {
            Ok(token.span)
        } else {
            Err(ParseError::new(
                CoreError::NomUnexpectedToken { line: token.line },
                token.span,
            ))
        }
    }

    /// Returns the last observed line number or `1` when empty.
    fn last_line(&self) -> usize {
        self.tokens
            .get(self.position.saturating_sub(1))
            .map_or(1, |token| token.line)
    }

    /// Returns a visible span for premature end-of-input errors based on the last meaningful token.
    fn eof_span(&self) -> SourceSpan {
        let mut cursor_index = self.position;
        while cursor_index > 0 {
            cursor_index -= 1;
            let token = &self.tokens[cursor_index];
            if token.kind != TokenKind::Newline {
                return token.span;
            }
        }
        SourceSpan::new(self.source_len, self.source_len)
    }

    /// Consumes and returns the next token or errors on premature end of input.
    fn next_required(&mut self) -> Result<&'a Token, ParseError> {
        let Some(token) = self.tokens.get(self.position) else {
            return Err(ParseError::new(
                CoreError::NomUnexpectedToken {
                    line: self.last_line(),
                },
                self.eof_span(),
            ));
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
        keyword_span: SourceSpan,
    ) -> Result<RawStatement, ParseError> {
        let mut arguments = Vec::new();
        while let Some(token) = self.peek() {
            if !self.consume_statement_token(token, &mut arguments)? {
                let full_span = arguments
                    .last()
                    .map_or(keyword_span, |last| keyword_span.merge(last.span));
                return Ok(RawStatement {
                    arguments,
                    keyword,
                    keyword_span,
                    line,
                    span: full_span,
                });
            }
        }
        let full_span = arguments
            .last()
            .map_or(keyword_span, |last| keyword_span.merge(last.span));
        Err(ParseError::new(
            CoreError::NomUnexpectedToken { line },
            full_span,
        ))
    }

    /// Skips any consecutive line-break tokens at the cursor.
    fn skip_newlines(&mut self) {
        while matches!(self.peek(), Some(token) if token.kind == TokenKind::Newline) {
            self.position += 1;
        }
    }
}

/// Locates the source byte span of the `document "<id>"` literal for duplicate-ID diagnostics.
#[must_use]
pub(crate) fn find_document_id_span(source: &str) -> SourceSpan {
    let Ok(tokens) = tokenize_nom_with_spans(source) else {
        return SourceSpan::new(0, 0);
    };
    if let (Some(first), Some(second)) = (tokens.first(), tokens.get(1)) {
        if matches!(&first.kind, TokenKind::Bare(keyword) if keyword == "document")
            && matches!(second.kind, TokenKind::Quoted(_))
        {
            return second.span;
        }
    }
    tokens
        .first()
        .map_or(SourceSpan::new(0, 0), |token| token.span)
}

/// Parses a complete `.nom` plain-text document into a validated [`NomDocument`].
///
/// # Errors
///
/// Returns [`CoreError`] when lexical scanning, grammar rules, bounds, or
/// document invariants fail.
pub fn parse_nom_document(source: &str) -> Result<NomDocument, CoreError> {
    parse_nom_document_spanned(source).map_err(|parse_error| parse_error.error)
}

/// Parses a complete `.nom` document returning a structured [`NomDiagnostic`] with highlight range on failure.
///
/// # Errors
///
/// Returns [`NomDiagnostic`] with exact line, column, and UTF-16 offset coordinates on failure.
pub fn parse_nom_document_detailed(source: &str) -> Result<NomDocument, NomDiagnostic> {
    parse_nom_document_spanned(source)
        .map_err(|parse_error| build_nom_diagnostic(source, &parse_error.error, parse_error.span))
}

/// Extracts all arguments of a statement as quoted strings.
fn all_quoted_args(statement: &RawStatement) -> Result<Vec<String>, ParseError> {
    let mut values = Vec::with_capacity(statement.arguments.len());
    for token in &statement.arguments {
        match &token.kind {
            TokenKind::Quoted(value) => values.push(value.clone()),
            TokenKind::Bare(_)
            | TokenKind::LeftBrace
            | TokenKind::Newline
            | TokenKind::RightBrace => {
                return Err(ParseError::new(
                    CoreError::NomUnexpectedToken { line: token.line },
                    token.span,
                ));
            }
        }
    }
    Ok(values)
}

/// Extracts all arguments of a statement as string representations (quoted or bare).
fn all_string_args(statement: &RawStatement) -> Result<Vec<String>, ParseError> {
    let mut values = Vec::with_capacity(statement.arguments.len());
    for token in &statement.arguments {
        match &token.kind {
            TokenKind::Bare(value) | TokenKind::Quoted(value) => values.push(value.clone()),
            TokenKind::LeftBrace | TokenKind::Newline | TokenKind::RightBrace => {
                return Err(ParseError::new(
                    CoreError::NomUnexpectedToken { line: token.line },
                    token.span,
                ));
            }
        }
    }
    Ok(values)
}

/// Applies one directive statement to a [`QueryBlock`] under construction.
fn apply_query_statement(
    query: &mut QueryBlock,
    statement: &RawStatement,
) -> Result<(), ParseError> {
    match statement.keyword.as_str() {
        "filter_kind" => {
            let (raw, arg_span) = single_quoted_arg(statement)?;
            query.filter_kind = Some(DocumentKind::from_str_name(&raw).ok_or(ParseError::new(
                CoreError::NomInvalidValue {
                    line: statement.line,
                },
                arg_span,
            ))?);
            Ok(())
        }
        "filter_property" => {
            let (key, key_span, value) = two_quoted_args(statement)?;
            if !is_valid_identifier(&key) {
                return Err(ParseError::new(CoreError::InvalidIdentifier, key_span));
            }
            query.filter_property_key = Some(key);
            query.filter_property_value = Some(value);
            Ok(())
        }
        "filter_tag" => {
            let (tag, _) = single_quoted_arg(statement)?;
            query.filter_tag = Some(tag);
            Ok(())
        }
        "filter_template" => {
            let (template_id, arg_span) = single_quoted_arg(statement)?;
            if !is_valid_identifier(&template_id) {
                return Err(ParseError::new(CoreError::InvalidIdentifier, arg_span));
            }
            query.filter_template = Some(template_id);
            Ok(())
        }
        "heading" => {
            let (heading, _) = single_quoted_arg(statement)?;
            query.heading = heading;
            Ok(())
        }
        "limit" => {
            query.limit = parse_limit_arg(statement)?;
            Ok(())
        }
        _ => Err(ParseError::new(
            CoreError::NomUnexpectedToken {
                line: statement.line,
            },
            statement.span,
        )),
    }
}

/// Converts raw block statements into a typed [`BlockPayload`].
fn build_block_payload(
    block_type: &str,
    block_type_span: SourceSpan,
    header_span: SourceSpan,
    statements: Vec<RawStatement>,
) -> Result<BlockPayload, ParseError> {
    match block_type {
        "callout" => build_callout_payload(statements),
        "checklist" => build_checklist_payload(statements),
        "heading" => build_heading_payload(header_span, &statements),
        "properties" => build_properties_payload(statements),
        "query" => build_query_payload(&statements),
        "text" => build_text_payload(statements),
        _ => build_custom_payload(block_type, block_type_span, statements),
    }
}

/// Builds a `callout` block payload from its parsed statements.
fn build_callout_payload(statements: Vec<RawStatement>) -> Result<BlockPayload, ParseError> {
    let mut body = String::new();
    let mut heading = String::new();
    let mut tone = CalloutTone::Info;

    for statement in statements {
        match statement.keyword.as_str() {
            "body" => body = single_quoted_arg(&statement)?.0,
            "heading" => heading = single_quoted_arg(&statement)?.0,
            "tone" => {
                let (raw_tone, arg_span) = single_quoted_arg(&statement)?;
                tone = CalloutTone::from_str_name(&raw_tone).ok_or(ParseError::new(
                    CoreError::NomInvalidValue {
                        line: statement.line,
                    },
                    arg_span,
                ))?;
            }
            _ => {
                return Err(ParseError::new(
                    CoreError::NomUnexpectedToken {
                        line: statement.line,
                    },
                    statement.span,
                ));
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
fn build_checklist_payload(statements: Vec<RawStatement>) -> Result<BlockPayload, ParseError> {
    let mut items = Vec::with_capacity(statements.len());
    for statement in statements {
        items.push(parse_checklist_item(&statement)?);
    }
    Ok(BlockPayload::Checklist { items })
}

/// Builds a lossless custom block payload for unrecognized block types.
fn build_custom_payload(
    block_type: &str,
    block_type_span: SourceSpan,
    statements: Vec<RawStatement>,
) -> Result<BlockPayload, ParseError> {
    if !is_valid_identifier(block_type) {
        return Err(ParseError::new(
            CoreError::InvalidIdentifier,
            block_type_span,
        ));
    }
    let mut entries = Vec::with_capacity(statements.len());
    for statement in statements {
        if !is_valid_identifier(&statement.keyword) {
            return Err(ParseError::new(
                CoreError::InvalidIdentifier,
                statement.keyword_span,
            ));
        }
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
fn build_heading_payload(
    header_span: SourceSpan,
    statements: &[RawStatement],
) -> Result<BlockPayload, ParseError> {
    let mut builder = HeadingBuilder::new(header_span);
    for statement in statements {
        builder.apply_statement(statement)?;
    }
    builder.build()
}

/// Builds a `properties` block payload from its parsed statements.
fn build_properties_payload(statements: Vec<RawStatement>) -> Result<BlockPayload, ParseError> {
    let mut entries = Vec::with_capacity(statements.len());
    for statement in statements {
        if !is_valid_identifier(&statement.keyword) {
            return Err(ParseError::new(
                CoreError::InvalidIdentifier,
                statement.keyword_span,
            ));
        }
        let (value, _) = single_quoted_arg(&statement)?;
        entries.push(PropertyEntry {
            key: statement.keyword,
            value,
        });
    }
    Ok(BlockPayload::Properties { entries })
}

/// Builds a `query` block payload from its parsed statements.
fn build_query_payload(statements: &[RawStatement]) -> Result<BlockPayload, ParseError> {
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
fn build_text_payload(statements: Vec<RawStatement>) -> Result<BlockPayload, ParseError> {
    let mut body = String::new();
    for statement in statements {
        if statement.keyword != "body" {
            return Err(ParseError::new(
                CoreError::NomUnexpectedToken {
                    line: statement.line,
                },
                statement.span,
            ));
        }
        body = single_quoted_arg(&statement)?.0;
    }
    Ok(BlockPayload::Text { body })
}

/// Parses a single `block "<id>" <type> { ... }` construct.
fn parse_block(
    cursor: &mut TokenCursor<'_>,
    block_keyword_span: SourceSpan,
    seen_block_ids: &mut HashSet<String>,
) -> Result<NomBlock, ParseError> {
    let (block_id, _, block_id_span) = cursor.expect_quoted()?;
    if !is_valid_identifier(&block_id) {
        return Err(ParseError::new(CoreError::InvalidIdentifier, block_id_span));
    }
    if !seen_block_ids.insert(block_id.clone()) {
        return Err(ParseError::new(
            CoreError::NomDuplicateBlockId,
            block_id_span,
        ));
    }

    let (block_type, _, block_type_span) = cursor.expect_bare()?;
    let header_span = block_keyword_span.merge(block_type_span);
    let _ = cursor.expect_left_brace()?;

    let statements = read_block_statements(cursor)?;
    let _ = cursor.expect_right_brace()?;

    let payload = build_block_payload(&block_type, block_type_span, header_span, statements)?;
    Ok(NomBlock {
        id: block_id,
        payload,
    })
}

/// Parses a single bare boolean (`true` or `false`) directive argument.
fn parse_bool_arg(statement: &RawStatement) -> Result<bool, ParseError> {
    if statement.arguments.len() != 1 {
        return Err(ParseError::new(
            CoreError::NomUnexpectedToken {
                line: statement.line,
            },
            statement.span,
        ));
    }
    let argument = &statement.arguments[0];
    match &argument.kind {
        TokenKind::Bare(flag) if flag == "true" => Ok(true),
        TokenKind::Bare(flag) if flag == "false" => Ok(false),
        TokenKind::Bare(_)
        | TokenKind::LeftBrace
        | TokenKind::Newline
        | TokenKind::Quoted(_)
        | TokenKind::RightBrace => Err(ParseError::new(
            CoreError::NomInvalidValue {
                line: statement.line,
            },
            argument.span,
        )),
    }
}

/// Parses a single `item <true|false> "<text>"` statement.
fn parse_checklist_item(statement: &RawStatement) -> Result<ChecklistItem, ParseError> {
    if statement.keyword != "item" || statement.arguments.len() != 2 {
        return Err(ParseError::new(
            CoreError::NomUnexpectedToken {
                line: statement.line,
            },
            statement.span,
        ));
    }

    let flag_token = &statement.arguments[0];
    let done = match &flag_token.kind {
        TokenKind::Bare(flag) if flag == "true" => true,
        TokenKind::Bare(flag) if flag == "false" => false,
        TokenKind::Bare(_)
        | TokenKind::LeftBrace
        | TokenKind::Newline
        | TokenKind::Quoted(_)
        | TokenKind::RightBrace => {
            return Err(ParseError::new(
                CoreError::NomInvalidValue {
                    line: statement.line,
                },
                flag_token.span,
            ));
        }
    };

    let text_token = &statement.arguments[1];
    let text = match &text_token.kind {
        TokenKind::Quoted(value) => value.clone(),
        TokenKind::Bare(_) | TokenKind::LeftBrace | TokenKind::Newline | TokenKind::RightBrace => {
            return Err(ParseError::new(
                CoreError::NomUnexpectedToken {
                    line: statement.line,
                },
                text_token.span,
            ));
        }
    };

    Ok(ChecklistItem { done, text })
}

/// Parses top-level directives and blocks inside a `document { ... }` body.
fn parse_document_body(
    cursor: &mut TokenCursor<'_>,
    builder: &mut DocumentBuilder,
) -> Result<(), ParseError> {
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
) -> Result<(), ParseError> {
    let (keyword, line, keyword_span) = cursor.expect_bare()?;
    if keyword == "block" {
        if builder.blocks.len() >= MAX_BLOCKS_PER_DOCUMENT {
            return Err(ParseError::new(
                CoreError::NomMaxBlocksExceeded {
                    max_blocks: MAX_BLOCKS_PER_DOCUMENT,
                },
                keyword_span,
            ));
        }
        let block = parse_block(cursor, keyword_span, &mut builder.seen_block_ids)?;
        builder.blocks.push(block);
        return Ok(());
    }

    let statement = cursor.read_statement_arguments(keyword, line, keyword_span)?;
    builder.apply_statement(&statement)
}

/// Parses a `level <1..=6>` directive argument for a `heading` building block.
fn parse_heading_level_arg(statement: &RawStatement) -> Result<u8, ParseError> {
    if statement.arguments.len() != 1 {
        return Err(ParseError::new(
            CoreError::NomUnexpectedToken {
                line: statement.line,
            },
            statement.span,
        ));
    }
    let argument = &statement.arguments[0];
    let TokenKind::Bare(raw_level) = &argument.kind else {
        return Err(ParseError::new(
            CoreError::NomInvalidHeadingLevel {
                line: statement.line,
            },
            argument.span,
        ));
    };
    let parsed = raw_level.parse::<u8>().map_err(|_| {
        ParseError::new(
            CoreError::NomInvalidHeadingLevel {
                line: statement.line,
            },
            argument.span,
        )
    })?;
    if !(MIN_HEADING_LEVEL..=MAX_HEADING_LEVEL).contains(&parsed) {
        return Err(ParseError::new(
            CoreError::NomInvalidHeadingLevel {
                line: statement.line,
            },
            argument.span,
        ));
    }
    Ok(parsed)
}

/// Parses a `limit <1..=200>` statement argument.
fn parse_limit_arg(statement: &RawStatement) -> Result<u32, ParseError> {
    if statement.arguments.len() != 1 {
        return Err(ParseError::new(
            CoreError::NomUnexpectedToken {
                line: statement.line,
            },
            statement.span,
        ));
    }
    let argument = &statement.arguments[0];
    let TokenKind::Bare(raw_number) = &argument.kind else {
        return Err(ParseError::new(
            CoreError::NomInvalidValue {
                line: statement.line,
            },
            argument.span,
        ));
    };
    let parsed = raw_number.parse::<u32>().map_err(|_| {
        ParseError::new(
            CoreError::NomInvalidValue {
                line: statement.line,
            },
            argument.span,
        )
    })?;
    if parsed == 0 || parsed > MAX_QUERY_LIMIT {
        return Err(ParseError::new(
            CoreError::NomInvalidValue {
                line: statement.line,
            },
            argument.span,
        ));
    }
    Ok(parsed)
}

/// Core single-pass parser returning either a validated [`NomDocument`] or a spanned [`ParseError`].
fn parse_nom_document_spanned(source: &str) -> Result<NomDocument, ParseError> {
    let tokens = tokenize_nom_with_spans(source)
        .map_err(|lex_error| ParseError::new(lex_error.error, lex_error.span))?;
    let mut cursor = TokenCursor::new(&tokens, source.len());

    let (keyword, line, keyword_span) = cursor.expect_bare()?;
    if keyword != "document" {
        return Err(ParseError::new(
            CoreError::NomUnexpectedToken { line },
            keyword_span,
        ));
    }
    let (document_id, _, document_id_span) = cursor.expect_quoted()?;
    if !is_valid_identifier(&document_id) {
        return Err(ParseError::new(
            CoreError::InvalidIdentifier,
            document_id_span,
        ));
    }
    let _ = cursor.expect_left_brace()?;

    let mut builder = DocumentBuilder::new(document_id, keyword_span.merge(document_id_span));
    parse_document_body(&mut cursor, &mut builder)?;
    let _ = cursor.expect_right_brace()?;
    cursor.skip_newlines();

    if let Some(trailing) = cursor.peek() {
        return Err(ParseError::new(
            CoreError::NomUnexpectedToken {
                line: trailing.line,
            },
            trailing.span,
        ));
    }

    builder.build()
}

/// Reads all statements inside a `block { ... }` body enforcing [`MAX_STATEMENTS_PER_BLOCK`].
fn read_block_statements(cursor: &mut TokenCursor<'_>) -> Result<Vec<RawStatement>, ParseError> {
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
            return Err(ParseError::new(
                CoreError::NomMaxDepthExceeded {
                    max_depth: MAX_BLOCK_DEPTH,
                },
                token.span,
            ));
        }
        if statements.len() >= MAX_STATEMENTS_PER_BLOCK {
            return Err(ParseError::new(
                CoreError::NomMaxStatementsExceeded {
                    max_statements: MAX_STATEMENTS_PER_BLOCK,
                },
                token.span,
            ));
        }
        let (keyword, line, keyword_span) = cursor.expect_bare()?;
        let statement = cursor.read_statement_arguments(keyword, line, keyword_span)?;
        statements.push(statement);
    }
    Ok(statements)
}

/// Extracts exactly one quoted string argument and its span from a statement.
fn single_quoted_arg(statement: &RawStatement) -> Result<(String, SourceSpan), ParseError> {
    if statement.arguments.len() != 1 {
        return Err(ParseError::new(
            CoreError::NomUnexpectedToken {
                line: statement.line,
            },
            statement.span,
        ));
    }
    let argument = &statement.arguments[0];
    match &argument.kind {
        TokenKind::Quoted(value) => Ok((value.clone(), argument.span)),
        TokenKind::Bare(_) | TokenKind::LeftBrace | TokenKind::Newline | TokenKind::RightBrace => {
            Err(ParseError::new(
                CoreError::NomUnexpectedToken {
                    line: statement.line,
                },
                argument.span,
            ))
        }
    }
}

/// Extracts exactly two quoted string arguments (returning the first key's span) from a statement.
fn two_quoted_args(statement: &RawStatement) -> Result<(String, SourceSpan, String), ParseError> {
    if statement.arguments.len() != 2 {
        return Err(ParseError::new(
            CoreError::NomUnexpectedToken {
                line: statement.line,
            },
            statement.span,
        ));
    }
    let first_token = &statement.arguments[0];
    let first = match &first_token.kind {
        TokenKind::Quoted(value) => value.clone(),
        TokenKind::Bare(_) | TokenKind::LeftBrace | TokenKind::Newline | TokenKind::RightBrace => {
            return Err(ParseError::new(
                CoreError::NomUnexpectedToken {
                    line: statement.line,
                },
                first_token.span,
            ));
        }
    };
    let second_token = &statement.arguments[1];
    let second = match &second_token.kind {
        TokenKind::Quoted(value) => value.clone(),
        TokenKind::Bare(_) | TokenKind::LeftBrace | TokenKind::Newline | TokenKind::RightBrace => {
            return Err(ParseError::new(
                CoreError::NomUnexpectedToken {
                    line: statement.line,
                },
                second_token.span,
            ));
        }
    };
    Ok((first, first_token.span, second))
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

    fn extract_utf16_slice(source: &str, diagnostic: &NomDiagnostic) -> String {
        let units: Vec<u16> = source.encode_utf16().collect();
        String::from_utf16(&units[diagnostic.start_offset..diagnostic.end_offset])
            .expect("UTF-16 range must decode cleanly")
    }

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

    #[test]
    fn detailed_parser_pinpoints_exact_ranges_across_syntax_and_semantic_errors() {
        let cases: Vec<(&str, &str, usize, &str)> = vec![
            (
                "document \"doc-1\" {\n    kind \"invalid_kind\"\n}\n",
                "nom_invalid_value",
                2,
                "\"invalid_kind\"",
            ),
            (
                "document \"doc-1\" {\n    kind \"note\";\n}\n",
                "nom_unexpected_token",
                2,
                ";",
            ),
            (
                "document \"doc-1\" {\n    kind \"note\"\n    unknown_dir \"val\"\n}\n",
                "nom_unexpected_token",
                3,
                "unknown_dir \"val\"",
            ),
            (
                "document \"doc-1\" {\n    block \"b1\" text {\n        body \"ok\"\n    }\n}\n",
                "nom_missing_field",
                1,
                "document \"doc-1\"",
            ),
            (
                "document \"Bad ID\" {\n    kind \"note\"\n}\n",
                "invalid_identifier",
                1,
                "\"Bad ID\"",
            ),
            (
                "document \"doc-1\" {\n    kind \"note\"\n    block \"b1\" text {\n        body \"a\"\n    }\n    block \"b1\" text {\n        body \"b\"\n    }\n}\n",
                "nom_duplicate_block_id",
                6,
                "\"b1\"",
            ),
            (
                "document \"doc-1\" {\n    kind \"note\"\n    block \"b1\" heading {\n        level 99\n        text \"Hi\"\n    }\n}\n",
                "nom_invalid_heading_level",
                4,
                "99",
            ),
            (
                "document \"doc-1\" {\n    kind \"note\"\n    block \"b1\" text {\n        body \"unterminated\n    }\n}\n",
                "nom_control_character",
                4,
                "\"unterminated",
            ),
            (
                "document \"doc-1\" {\n    kind \"note\"\n    block \"b1\" properties {\n        BadKey \"val\"\n    }\n}\n",
                "invalid_identifier",
                4,
                "BadKey",
            ),
            (
                "document \"doc-1\" {\n    kind \"note\"\n",
                "nom_unexpected_token",
                2,
                "\"note\"",
            ),
        ];

        for (source, expected_code, expected_line, expected_slice) in cases {
            let diagnostic =
                parse_nom_document_detailed(source).expect_err("invalid .nom must return error");
            assert_eq!(diagnostic.code, expected_code, "code for:\n{source}");
            assert_eq!(diagnostic.start_line, expected_line, "line for:\n{source}");
            assert_eq!(
                extract_utf16_slice(source, &diagnostic),
                expected_slice,
                "highlighted slice mismatch for:\n{source}"
            );
        }
    }
}
