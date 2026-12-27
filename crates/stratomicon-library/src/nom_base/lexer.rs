// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Single-pass physical line lexer and argument token scanners for `NOM Base 1.0.0`.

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
    line: &'a [u8],
    line_number: usize,
    start: usize,
}

impl<'a> QuotedStringScanner<'a> {
    /// Creates a new scanner positioned immediately after the opening `"`.
    const fn new(line: &'a [u8], start: usize, line_number: usize) -> Self {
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
    fn check_token_bytes(&self, index: usize, width: usize) -> Result<(), NomBaseError> {
        let token_bytes = index.saturating_sub(self.start).saturating_add(width);
        if token_bytes > MAX_TOKEN_BYTES {
            return Err(NomBaseError::new(
                NomBaseErrorCode::LimitExceeded,
                self.line_number,
                self.start + 1,
            ));
        }
        Ok(())
    }

    /// Flushes the clean prefix preceding `\`, decodes one escape, and returns the next byte index.
    fn consume_escape(&mut self, backslash_index: usize) -> Result<usize, NomBaseError> {
        let escaped_index = backslash_index + 1;
        if escaped_index >= self.line.len() {
            return Err(NomBaseError::new(
                NomBaseErrorCode::UnterminatedString,
                self.line_number,
                self.line.len() + 1,
            ));
        }
        self.check_token_bytes(escaped_index, 1)?;
        let (escaped, width) = decode_utf8_scalar(self.line, escaped_index, self.line_number)?;
        self.check_token_bytes(escaped_index, width)?;
        let mapped = decode_escape_character(
            escaped,
            self.line_number,
            backslash_index + 1,
            escaped_index + 1,
        )?;
        let clean_prefix = self.validated_slice(self.chunk_start, backslash_index)?;
        let buffer = self.decoded.get_or_insert_with(|| {
            let prefix_length = backslash_index.saturating_sub(self.content_start);
            let capacity = prefix_length
                .saturating_add(QUOTED_ESCAPE_CAPACITY_SLACK)
                .min(MAX_TOKEN_BYTES);
            String::with_capacity(capacity)
        });
        buffer.push_str(clean_prefix);
        buffer.push(mapped);
        let next_index = escaped_index + width;
        self.chunk_start = next_index;
        Ok(next_index)
    }

    /// Validates the byte following closing `"` and emits the decoded string in one allocation
    /// when no escapes occurred.
    fn finish(self, quote_index: usize) -> Result<(String, usize), NomBaseError> {
        let after_quote = quote_index + 1;
        if self
            .line
            .get(after_quote)
            .is_some_and(|&next_byte| !matches!(next_byte, b' ' | b'\t' | b'#'))
        {
            return Err(NomBaseError::new(
                NomBaseErrorCode::UnexpectedToken,
                self.line_number,
                after_quote + 1,
            ));
        }

        let tail_start = if self.decoded.is_some() {
            self.chunk_start
        } else {
            self.content_start
        };
        let tail = self.validated_slice(tail_start, quote_index)?;
        let value = match self.decoded {
            Some(mut buffer) => {
                buffer.push_str(tail);
                buffer
            }
            None => tail.to_owned(),
        };
        Ok((value, after_quote))
    }

    /// Borrows a previously UTF-8-validated slice inside `self.line` without unsafe code.
    fn validated_slice(&self, start: usize, end: usize) -> Result<&'a str, NomBaseError> {
        let raw = self.line.get(start..end).unwrap_or_default();
        std::str::from_utf8(raw).map_err(|utf8_error| {
            NomBaseError::new(
                NomBaseErrorCode::UnexpectedToken,
                self.line_number,
                start + utf8_error.valid_up_to() + 1,
            )
        })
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
    line: &[u8],
    line_number: usize,
) -> Result<ParsedLine, NomBaseError> {
    let index = skip_horizontal_whitespace(line, 0);
    let Some(&first_byte) = line.get(index) else {
        return Ok(ParsedLine::Empty);
    };

    if let Some(special_line) = classify_leading_line_token(line, first_byte, index, line_number)? {
        return Ok(special_line);
    }

    let (directive, after_directive) = scan_directive_name(line, index, line_number)?;
    if line.get(after_directive) == Some(&b'{') {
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

/// Extracts raw bytes for the current physical line ending at `\n`, `\r\n`, or `EOF`, leaving
/// standalone `\r` inside the slice for lexing.
pub(super) fn slice_physical_line_bytes(bytes: &[u8], start: usize) -> (&[u8], usize, bool) {
    let mut index = start;
    let (line_end, next_cursor, ended_with_newline) = loop {
        let Some(&byte) = bytes.get(index) else {
            break (bytes.len(), bytes.len(), false);
        };
        if byte == b'\n' {
            break (index, index + 1, true);
        }
        if byte == b'\r' {
            if bytes.get(index + 1) == Some(&b'\n') {
                break (index, index + 2, true);
            }
            break (index + 1, index + 1, false);
        }
        index += 1;
    };
    (
        bytes.get(start..line_end).unwrap_or_default(),
        next_cursor,
        ended_with_newline,
    )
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

/// Borrows a previously ASCII-validated byte range inside `line` as `&str` without unsafe code.
fn ascii_slice(
    line: &[u8],
    start: usize,
    end: usize,
    line_number: usize,
) -> Result<&str, NomBaseError> {
    let raw = line.get(start..end).unwrap_or_default();
    std::str::from_utf8(raw)
        .map_err(|_| NomBaseError::new(NomBaseErrorCode::UnexpectedToken, line_number, start + 1))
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
    line: &[u8],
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

/// Decodes one UTF-8 scalar starting at `index` in `bytes`, failing with `UnexpectedToken` at
/// `(line_number, index + 1)` on ill-formed UTF-8 (`NOM-LEX-001`).
fn decode_utf8_scalar(
    bytes: &[u8],
    index: usize,
    line_number: usize,
) -> Result<(char, usize), NomBaseError> {
    let &first_byte = bytes.get(index).ok_or_else(|| {
        NomBaseError::new(NomBaseErrorCode::UnexpectedToken, line_number, index + 1)
    })?;
    if first_byte < 0x80 {
        return Ok((char::from(first_byte), 1));
    }
    let width = match first_byte {
        0xC2..=0xDF => 2,
        0xE0..=0xEF => 3,
        0xF0..=0xF4 => 4,
        _ => {
            return Err(NomBaseError::new(
                NomBaseErrorCode::UnexpectedToken,
                line_number,
                index + 1,
            ));
        }
    };
    let slice = bytes
        .get(index..index.saturating_add(width))
        .ok_or_else(|| {
            NomBaseError::new(NomBaseErrorCode::UnexpectedToken, line_number, index + 1)
        })?;
    let text = std::str::from_utf8(slice).map_err(|_| {
        NomBaseError::new(NomBaseErrorCode::UnexpectedToken, line_number, index + 1)
    })?;
    let scalar = text.chars().next().ok_or_else(|| {
        NomBaseError::new(NomBaseErrorCode::UnexpectedToken, line_number, index + 1)
    })?;
    Ok((scalar, width))
}

/// Scans one `BareWord` argument, enforcing `MAX_ARGS_PER_STMT`, and pushes it onto `arguments`.
fn push_bare_argument(
    line: &[u8],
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
    line: &[u8],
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
    line: &[u8],
    start: usize,
    line_number: usize,
) -> Result<(String, usize), NomBaseError> {
    let mut index = start;
    while let Some(&byte) = line.get(index) {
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
    let word = ascii_slice(line, start, index, line_number)?;
    Ok((word.to_owned(), index))
}

/// Scans and validates the leading `<directive_name>` token of a statement line.
fn scan_directive_name(
    line: &[u8],
    start: usize,
    line_number: usize,
) -> Result<(String, usize), NomBaseError> {
    let mut index = start;
    while let Some(&byte) = line.get(index) {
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
        if index - start > MAX_IDENTIFIER_LENGTH {
            return Err(NomBaseError::new(
                NomBaseErrorCode::LimitExceeded,
                line_number,
                start + 1,
            ));
        }
    }

    let word = ascii_slice(line, start, index, line_number)?;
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
    line: &[u8],
    start: usize,
    line_number: usize,
) -> Result<(String, usize), NomBaseError> {
    let mut scanner = QuotedStringScanner::new(line, start, line_number);
    let mut index = start + 1;

    while let Some(&byte) = line.get(index) {
        scanner.check_token_bytes(index, 1)?;
        if byte < 0x80 {
            match byte {
                b'"' => return scanner.finish(index),
                b'\\' => {
                    index = scanner.consume_escape(index)?;
                }
                b'\r' | b'\n' => {
                    return Err(NomBaseError::new(
                        NomBaseErrorCode::UnterminatedString,
                        line_number,
                        index + 1,
                    ));
                }
                other if model::is_forbidden_nom_scalar(char::from(other)) => {
                    return Err(NomBaseError::new(
                        NomBaseErrorCode::UnexpectedToken,
                        line_number,
                        index + 1,
                    ));
                }
                _ => {
                    index += 1;
                }
            }
            continue;
        }
        let (scalar, width) = decode_utf8_scalar(line, index, line_number)?;
        scanner.check_token_bytes(index, width)?;
        if model::is_forbidden_nom_scalar(scalar) {
            return Err(NomBaseError::new(
                NomBaseErrorCode::UnexpectedToken,
                line_number,
                index + 1,
            ));
        }
        index += width;
    }

    Err(NomBaseError::new(
        NomBaseErrorCode::UnterminatedString,
        line_number,
        line.len() + 1,
    ))
}

/// Scans argument tokens after `<directive_name>` up to optional `{`, `#`, or end of line.
fn scan_statement_tail(
    line: &[u8],
    start: usize,
    line_number: usize,
) -> Result<(Vec<SpannedArgument>, bool), NomBaseError> {
    let mut index = start;
    let mut arguments = Vec::new();

    while index < line.len() {
        let before_whitespace = index;
        index = skip_horizontal_whitespace(line, index);
        let Some(&byte) = line.get(index) else {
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
    line: &[u8],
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
    line: &[u8],
    hash_index: usize,
    line_number: usize,
) -> Result<(), NomBaseError> {
    let mut index = hash_index;
    while let Some(&byte) = line.get(index) {
        if byte < 0x80 {
            if byte == b'\r' || model::is_forbidden_nom_scalar(char::from(byte)) {
                return Err(NomBaseError::new(
                    NomBaseErrorCode::UnexpectedToken,
                    line_number,
                    index + 1,
                ));
            }
            index += 1;
            continue;
        }
        let (scalar, width) = decode_utf8_scalar(line, index, line_number)?;
        if model::is_forbidden_nom_scalar(scalar) {
            return Err(NomBaseError::new(
                NomBaseErrorCode::UnexpectedToken,
                line_number,
                index + 1,
            ));
        }
        index += width;
    }
    Ok(())
}

/// Validates that only horizontal whitespace and an optional `#` comment follow `{` or `}`.
fn validate_trailing_whitespace_and_comment(
    line: &[u8],
    start: usize,
    line_number: usize,
) -> Result<(), NomBaseError> {
    let index = skip_horizontal_whitespace(line, start);
    let Some(&byte) = line.get(index) else {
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
