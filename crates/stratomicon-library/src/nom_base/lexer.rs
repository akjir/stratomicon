// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Single-pass physical line lexer and argument token scanners for `NOM Base 1.0.0`.

use std::str::CharIndices;

use crate::nom_base::model::{
    self, ArgumentToken, NomBaseError, NomBaseErrorCode, SourceSpan, MAX_ARGS_PER_STMT,
    MAX_IDENTIFIER_LENGTH, MAX_TOKEN_BYTES,
};
use crate::nom_id;
use crate::NomUtcTimestamp;

/// Initial extra byte slack reserved when lazily allocating an escaped quoted string buffer.
const QUOTED_ESCAPE_CAPACITY_SLACK: usize = 16;

/// Decoded single physical statement line with 1-based coordinates.
pub(super) enum ParsedLine {
    /// Closing `}` line.
    CloseBrace { column: usize, line: usize },
    /// Blank or `#`-comment-only line.
    Empty,
    /// Field statement `<directive> <arg1> [<arg2> ...]`.
    Field {
        arguments: Vec<SpannedArgument>,
        directive: String,
        directive_column: usize,
        line: usize,
    },
    /// Opening block header `<directive> [<arg>...] {`.
    OpenBlock {
        arguments: Vec<SpannedArgument>,
        directive: String,
        directive_column: usize,
        line: usize,
    },
}

/// Argument token paired with its 1-based UTF-8 byte column.
pub(super) struct SpannedArgument {
    /// One-based UTF-8 byte column where the token started.
    pub(super) column: usize,
    /// Lexical argument value.
    pub(super) token: ArgumentToken,
}

/// Single-byte classification step inside [`scan_bare_word`].
enum BareWordStep {
    /// Byte belongs to the current bare word.
    Continue,
    /// Byte terminates the bare word cleanly.
    Stop,
}

/// Stateful bulk-slicing decoder for a single double-quoted string literal.
struct QuotedStringScanner<'a> {
    chunk_start: usize,
    content_start: usize,
    decoded: Option<String>,
    line: &'a str,
    line_number: usize,
    start: usize,
}

impl<'a> QuotedStringScanner<'a> {
    /// Creates a new scanner positioned immediately after the opening `"`.
    const fn new(line: &'a str, start: usize, line_number: usize) -> Self {
        Self {
            chunk_start: start + 1,
            content_start: start + 1,
            decoded: None,
            line,
            line_number,
            start,
        }
    }

    /// Rejects quoted tokens whose raw byte width exceeds `MAX_TOKEN_BYTES`.
    fn check_token_limit(&self, absolute_index: usize, scalar: char) -> Result<(), NomBaseError> {
        let token_bytes = absolute_index
            .saturating_sub(self.start)
            .saturating_add(scalar.len_utf8());
        if token_bytes > MAX_TOKEN_BYTES {
            return Err(NomBaseError::new(
                NomBaseErrorCode::LimitExceeded,
                self.line_number,
                self.start + 1,
            ));
        }
        Ok(())
    }

    /// Flushes the clean prefix preceding `\`, decodes one escape, and advances `chunk_start`.
    fn consume_escape(
        &mut self,
        backslash_index: usize,
        characters: &mut CharIndices<'_>,
    ) -> Result<(), NomBaseError> {
        let Some((escaped_relative, escaped)) = characters.next() else {
            return Err(NomBaseError::new(
                NomBaseErrorCode::UnterminatedString,
                self.line_number,
                self.line.len() + 1,
            ));
        };
        let escaped_index = self.content_start + escaped_relative;
        self.check_token_limit(escaped_index, escaped)?;
        let mapped = decode_escape_character(
            escaped,
            self.line_number,
            backslash_index + 1,
            escaped_index + 1,
        )?;
        let buffer = self.decoded.get_or_insert_with(|| {
            let prefix_length = backslash_index.saturating_sub(self.content_start);
            let capacity = prefix_length
                .saturating_add(QUOTED_ESCAPE_CAPACITY_SLACK)
                .min(MAX_TOKEN_BYTES);
            String::with_capacity(capacity)
        });
        if let Some(clean_prefix) = self.line.get(self.chunk_start..backslash_index) {
            buffer.push_str(clean_prefix);
        }
        buffer.push(mapped);
        self.chunk_start = escaped_index + escaped.len_utf8();
        Ok(())
    }

    /// Validates the byte following closing `"` and emits the decoded string in one allocation
    /// when no escapes occurred.
    fn finish(self, quote_index: usize) -> Result<(String, usize), NomBaseError> {
        let after_quote = quote_index + 1;
        if self
            .line
            .as_bytes()
            .get(after_quote)
            .is_some_and(|&next_byte| !matches!(next_byte, b' ' | b'\t' | b'#'))
        {
            return Err(NomBaseError::new(
                NomBaseErrorCode::UnexpectedToken,
                self.line_number,
                after_quote + 1,
            ));
        }

        let value = match self.decoded {
            Some(mut buffer) => {
                if let Some(tail) = self.line.get(self.chunk_start..quote_index) {
                    buffer.push_str(tail);
                }
                buffer
            }
            None => self
                .line
                .get(self.content_start..quote_index)
                .unwrap_or_default()
                .to_owned(),
        };
        Ok((value, after_quote))
    }
}

/// Control step returned by [`scan_tail_token`] for [`scan_statement_tail`].
enum TailStep {
    /// Continue scanning arguments at the next byte index.
    Continue(usize),
    /// Statement terminated cleanly as a Field line.
    EndField,
    /// Statement terminated cleanly as an opening block header `{`.
    OpenBlock,
}

/// Lexes a single physical line (without line terminator) into a [`ParsedLine`].
pub(super) fn lex_physical_line(
    line: &str,
    line_number: usize,
) -> Result<ParsedLine, NomBaseError> {
    let bytes = line.as_bytes();
    let index = skip_horizontal_whitespace(bytes, 0);
    let Some(&first_byte) = bytes.get(index) else {
        return Ok(ParsedLine::Empty);
    };

    if let Some(special_line) = classify_leading_line_token(line, first_byte, index, line_number)? {
        return Ok(special_line);
    }

    let (directive, after_directive) = scan_directive_name(line, index, line_number)?;
    if bytes.get(after_directive) == Some(&b'{') {
        return Err(NomBaseError::new(
            NomBaseErrorCode::InvalidBlockHeader,
            line_number,
            after_directive + 1,
        ));
    }

    let (arguments, is_open_block) = scan_statement_tail(line, after_directive, line_number)?;
    if is_open_block {
        Ok(ParsedLine::OpenBlock {
            arguments,
            directive,
            directive_column: index + 1,
            line: line_number,
        })
    } else {
        Ok(ParsedLine::Field {
            arguments,
            directive,
            directive_column: index + 1,
            line: line_number,
        })
    }
}

/// Computes 1-based `(line, column)` for a byte offset inside a partially valid UTF-8 buffer.
pub(super) fn line_column_at_byte(bytes: &[u8], offset: usize) -> (usize, usize) {
    let prefix = bytes.get(..offset.min(bytes.len())).unwrap_or_default();
    let mut line: usize = 1;
    let mut column: usize = 1;
    for &byte in prefix {
        if byte == b'\n' {
            line += 1;
            column = 1;
        } else {
            column += 1;
        }
    }
    (line, column)
}

/// Parses an unquoted strict 20-byte `NOM-TYPE-001` UTC timestamp argument.
pub(super) fn parse_timestamp_argument(
    argument: &SpannedArgument,
    line: usize,
) -> Result<NomUtcTimestamp, NomBaseError> {
    let ArgumentToken::BareWord(raw) = &argument.token else {
        return Err(NomBaseError::new(
            NomBaseErrorCode::InvalidTimestamp,
            line,
            argument.column,
        ));
    };
    NomUtcTimestamp::parse_strict(raw)
        .ok_or_else(|| NomBaseError::new(NomBaseErrorCode::InvalidTimestamp, line, argument.column))
}

/// Extracts the current physical line ending at `\n`, `\r\n`, or `EOF`, leaving standalone `\r` for lexing.
pub(super) fn slice_physical_line(input: &str, start: usize) -> (&str, usize, bool) {
    let bytes = input.as_bytes();
    let mut index = start;
    while let Some(&byte) = bytes.get(index) {
        if byte == b'\n' {
            return (input.get(start..index).unwrap_or_default(), index + 1, true);
        }
        if byte == b'\r' {
            return finish_carriage_return_line(input, bytes, start, index);
        }
        index += 1;
    }
    (input.get(start..).unwrap_or_default(), bytes.len(), false)
}

/// Splits parsed [`SpannedArgument`] items into parallel argument tokens and 1-based source spans.
pub(super) fn split_spanned_arguments(
    arguments: Vec<SpannedArgument>,
    line: usize,
) -> (Vec<ArgumentToken>, Vec<SourceSpan>) {
    let mut tokens = Vec::with_capacity(arguments.len());
    let mut spans = Vec::with_capacity(arguments.len());
    for item in arguments {
        tokens.push(item.token);
        spans.push(SourceSpan {
            column: item.column,
            line,
        });
    }
    (tokens, spans)
}

/// Consumes an unquoted safe-ASCII `<block_id>` argument without cloning its backing `String`.
pub(super) fn take_block_id_argument(
    argument: SpannedArgument,
    line: usize,
) -> Result<String, NomBaseError> {
    let ArgumentToken::BareWord(raw) = argument.token else {
        return Err(NomBaseError::new(
            NomBaseErrorCode::InvalidIdentifier,
            line,
            argument.column,
        ));
    };
    if raw.len() > MAX_IDENTIFIER_LENGTH {
        return Err(NomBaseError::new(
            NomBaseErrorCode::LimitExceeded,
            line,
            argument.column,
        ));
    }
    if !nom_id::is_valid_block_id(&raw) {
        return Err(NomBaseError::new(
            NomBaseErrorCode::InvalidIdentifier,
            line,
            argument.column,
        ));
    }
    Ok(raw)
}

/// Consumes an unquoted 10-character Base62 `<entity_id>` argument without cloning its backing `String`.
pub(super) fn take_entity_id_argument(
    argument: SpannedArgument,
    line: usize,
) -> Result<String, NomBaseError> {
    let ArgumentToken::BareWord(raw) = argument.token else {
        return Err(NomBaseError::new(
            NomBaseErrorCode::InvalidIdentifier,
            line,
            argument.column,
        ));
    };
    if !nom_id::is_valid_entity_id(&raw) {
        return Err(NomBaseError::new(
            NomBaseErrorCode::InvalidIdentifier,
            line,
            argument.column,
        ));
    }
    Ok(raw)
}

/// Classifies one byte while scanning a `BareWord` token.
fn classify_bare_word_byte(
    byte: u8,
    line_number: usize,
    column: usize,
) -> Result<BareWordStep, NomBaseError> {
    if matches!(byte, b' ' | b'\t' | b'#') {
        return Ok(BareWordStep::Stop);
    }
    if byte == b'{' {
        return Err(NomBaseError::new(
            NomBaseErrorCode::InvalidBlockHeader,
            line_number,
            column,
        ));
    }
    if matches!(byte, b'"' | b'}') || !(0x21..=0x7E).contains(&byte) {
        return Err(NomBaseError::new(
            NomBaseErrorCode::UnexpectedToken,
            line_number,
            column,
        ));
    }
    Ok(BareWordStep::Continue)
}

/// Handles non-directive leading bytes (`#`, `}`, `{`, `"`, standalone CR, or non-ASCII/control).
fn classify_leading_line_token(
    line: &str,
    first_byte: u8,
    index: usize,
    line_number: usize,
) -> Result<Option<ParsedLine>, NomBaseError> {
    match first_byte {
        b'#' => {
            validate_comment_tail(line, index, line_number)?;
            Ok(Some(ParsedLine::Empty))
        }
        b'}' => {
            validate_trailing_whitespace_and_comment(line, index + 1, line_number)?;
            Ok(Some(ParsedLine::CloseBrace {
                column: index + 1,
                line: line_number,
            }))
        }
        b'{' | b'"' => Err(NomBaseError::new(
            NomBaseErrorCode::InvalidDirectiveName,
            line_number,
            index + 1,
        )),
        byte if !(0x21..=0x7E).contains(&byte) => Err(NomBaseError::new(
            NomBaseErrorCode::UnexpectedToken,
            line_number,
            index + 1,
        )),
        _ => Ok(None),
    }
}

/// Decodes one escape character following `\` inside a `NOM Base 1.0.0` double-quoted string.
fn decode_escape_character(
    escaped: char,
    line_number: usize,
    backslash_column: usize,
    escaped_column: usize,
) -> Result<char, NomBaseError> {
    match escaped {
        '"' => Ok('"'),
        '\\' => Ok('\\'),
        'n' => Ok('\n'),
        'r' => Ok('\r'),
        't' => Ok('\t'),
        '\r' | '\n' => Err(NomBaseError::new(
            NomBaseErrorCode::UnterminatedString,
            line_number,
            escaped_column,
        )),
        _ => Err(NomBaseError::new(
            NomBaseErrorCode::InvalidEscapeSequence,
            line_number,
            backslash_column,
        )),
    }
}

/// Splits a `\r\n` physical line cleanly or exposes a standalone `\r` to the lexer for rejection.
fn finish_carriage_return_line<'a>(
    input: &'a str,
    bytes: &[u8],
    start: usize,
    carriage_index: usize,
) -> (&'a str, usize, bool) {
    if bytes.get(carriage_index + 1) == Some(&b'\n') {
        return (
            input.get(start..carriage_index).unwrap_or_default(),
            carriage_index + 2,
            true,
        );
    }
    (
        input.get(start..=carriage_index).unwrap_or_default(),
        carriage_index + 1,
        false,
    )
}

/// Scans one `BareWord` argument, enforcing `MAX_ARGS_PER_STMT`, and pushes it onto `arguments`.
fn push_bare_argument(
    line: &str,
    index: usize,
    line_number: usize,
    arguments: &mut Vec<SpannedArgument>,
) -> Result<TailStep, NomBaseError> {
    if arguments.len() >= MAX_ARGS_PER_STMT {
        return Err(NomBaseError::new(
            NomBaseErrorCode::LimitExceeded,
            line_number,
            index + 1,
        ));
    }
    let (word, next_index) = scan_bare_word(line, index, line_number)?;
    arguments.push(SpannedArgument {
        column: index + 1,
        token: ArgumentToken::BareWord(word),
    });
    Ok(TailStep::Continue(next_index))
}

/// Scans one `QuotedString` argument, enforcing separation and `MAX_ARGS_PER_STMT`.
fn push_quoted_argument(
    line: &str,
    index: usize,
    before_whitespace: usize,
    line_number: usize,
    arguments: &mut Vec<SpannedArgument>,
) -> Result<TailStep, NomBaseError> {
    if index == before_whitespace {
        return Err(NomBaseError::new(
            NomBaseErrorCode::UnexpectedToken,
            line_number,
            index + 1,
        ));
    }
    if arguments.len() >= MAX_ARGS_PER_STMT {
        return Err(NomBaseError::new(
            NomBaseErrorCode::LimitExceeded,
            line_number,
            index + 1,
        ));
    }
    let (decoded, next_index) = scan_quoted_string(line, index, line_number)?;
    arguments.push(SpannedArgument {
        column: index + 1,
        token: ArgumentToken::QuotedString(decoded),
    });
    Ok(TailStep::Continue(next_index))
}

/// Scans one `BareWord` token, validating `MAX_TOKEN_BYTES` and forbidden attached quotes or controls.
fn scan_bare_word(
    line: &str,
    start: usize,
    line_number: usize,
) -> Result<(String, usize), NomBaseError> {
    let bytes = line.as_bytes();
    let mut index = start;
    while let Some(&byte) = bytes.get(index) {
        if matches!(
            classify_bare_word_byte(byte, line_number, index + 1)?,
            BareWordStep::Stop
        ) {
            break;
        }
        index += 1;
        if index - start > MAX_TOKEN_BYTES {
            return Err(NomBaseError::new(
                NomBaseErrorCode::LimitExceeded,
                line_number,
                start + 1,
            ));
        }
    }
    Ok((line.get(start..index).unwrap_or_default().to_owned(), index))
}

/// Scans and validates the leading `<directive_name>` token of a statement line.
fn scan_directive_name(
    line: &str,
    start: usize,
    line_number: usize,
) -> Result<(String, usize), NomBaseError> {
    let bytes = line.as_bytes();
    let mut index = start;
    while let Some(&byte) = bytes.get(index) {
        if matches!(byte, b' ' | b'\t' | b'#' | b'{') {
            break;
        }
        if matches!(byte, b'"' | b'}') || !(0x21..=0x7E).contains(&byte) {
            return Err(NomBaseError::new(
                NomBaseErrorCode::UnexpectedToken,
                line_number,
                index + 1,
            ));
        }
        index += 1;
    }

    let word = line.get(start..index).unwrap_or_default();
    if word.len() > MAX_IDENTIFIER_LENGTH {
        return Err(NomBaseError::new(
            NomBaseErrorCode::LimitExceeded,
            line_number,
            start + 1,
        ));
    }
    if !nom_id::is_valid_directive_name(word) {
        return Err(NomBaseError::new(
            NomBaseErrorCode::InvalidDirectiveName,
            line_number,
            start + 1,
        ));
    }
    Ok((word.to_owned(), index))
}

/// Scans one double-quoted string `"..."`, decoding exact 5 escapes and enforcing `NOM-LEX-001`.
fn scan_quoted_string(
    line: &str,
    start: usize,
    line_number: usize,
) -> Result<(String, usize), NomBaseError> {
    let content_start = start + 1;
    let mut scanner = QuotedStringScanner::new(line, start, line_number);
    let mut characters = line.get(content_start..).unwrap_or_default().char_indices();

    while let Some((relative_index, scalar)) = characters.next() {
        let absolute_index = content_start + relative_index;
        scanner.check_token_limit(absolute_index, scalar)?;
        match scalar {
            '"' => return scanner.finish(absolute_index),
            '\\' => scanner.consume_escape(absolute_index, &mut characters)?,
            '\r' | '\n' => {
                return Err(NomBaseError::new(
                    NomBaseErrorCode::UnterminatedString,
                    line_number,
                    absolute_index + 1,
                ));
            }
            other if model::is_forbidden_nom_scalar(other) => {
                return Err(NomBaseError::new(
                    NomBaseErrorCode::UnexpectedToken,
                    line_number,
                    absolute_index + 1,
                ));
            }
            _ => {}
        }
    }

    Err(NomBaseError::new(
        NomBaseErrorCode::UnterminatedString,
        line_number,
        line.len() + 1,
    ))
}

/// Scans argument tokens after `<directive_name>` up to optional `{`, `#`, or end of line.
fn scan_statement_tail(
    line: &str,
    start: usize,
    line_number: usize,
) -> Result<(Vec<SpannedArgument>, bool), NomBaseError> {
    let bytes = line.as_bytes();
    let mut index = start;
    let mut arguments = Vec::new();

    while index < bytes.len() {
        let before_whitespace = index;
        index = skip_horizontal_whitespace(bytes, index);
        let Some(&byte) = bytes.get(index) else {
            break;
        };
        match scan_tail_token(
            line,
            byte,
            index,
            before_whitespace,
            line_number,
            &mut arguments,
        )? {
            TailStep::Continue(next_index) => index = next_index,
            TailStep::EndField => return Ok((arguments, false)),
            TailStep::OpenBlock => return Ok((arguments, true)),
        }
    }

    Ok((arguments, false))
}

/// Dispatches one statement-tail byte into an argument token, opening `{`, comment, or error.
fn scan_tail_token(
    line: &str,
    byte: u8,
    index: usize,
    before_whitespace: usize,
    line_number: usize,
    arguments: &mut Vec<SpannedArgument>,
) -> Result<TailStep, NomBaseError> {
    match byte {
        b'#' => {
            validate_comment_tail(line, index, line_number)?;
            Ok(TailStep::EndField)
        }
        b'{' => {
            if index == before_whitespace {
                return Err(NomBaseError::new(
                    NomBaseErrorCode::InvalidBlockHeader,
                    line_number,
                    index + 1,
                ));
            }
            validate_trailing_whitespace_and_comment(line, index + 1, line_number)?;
            Ok(TailStep::OpenBlock)
        }
        b'"' => push_quoted_argument(line, index, before_whitespace, line_number, arguments),
        b'}' => Err(NomBaseError::new(
            NomBaseErrorCode::UnexpectedToken,
            line_number,
            index + 1,
        )),
        printable if (0x21..=0x7E).contains(&printable) => {
            push_bare_argument(line, index, line_number, arguments)
        }
        _ => Err(NomBaseError::new(
            NomBaseErrorCode::UnexpectedToken,
            line_number,
            index + 1,
        )),
    }
}

/// Advances past ASCII spaces (`0x20`) and horizontal tabs (`0x09`).
fn skip_horizontal_whitespace(bytes: &[u8], mut index: usize) -> usize {
    while matches!(bytes.get(index), Some(b' ' | b'\t')) {
        index += 1;
    }
    index
}

/// Validates every scalar inside a `#` comment against `NOM-LEX-001` and standalone `CR`.
fn validate_comment_tail(
    line: &str,
    hash_index: usize,
    line_number: usize,
) -> Result<(), NomBaseError> {
    for (relative_index, scalar) in line.get(hash_index..).unwrap_or_default().char_indices() {
        if scalar == '\r' || model::is_forbidden_nom_scalar(scalar) {
            return Err(NomBaseError::new(
                NomBaseErrorCode::UnexpectedToken,
                line_number,
                hash_index + relative_index + 1,
            ));
        }
    }
    Ok(())
}

/// Validates that only horizontal whitespace and an optional `#` comment follow `{` or `}`.
fn validate_trailing_whitespace_and_comment(
    line: &str,
    start: usize,
    line_number: usize,
) -> Result<(), NomBaseError> {
    let bytes = line.as_bytes();
    let index = skip_horizontal_whitespace(bytes, start);
    let Some(&byte) = bytes.get(index) else {
        return Ok(());
    };
    if byte == b'#' {
        return validate_comment_tail(line, index, line_number);
    }
    Err(NomBaseError::new(
        NomBaseErrorCode::UnexpectedToken,
        line_number,
        index + 1,
    ))
}
