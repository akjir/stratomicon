// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Single-pass physical line lexer and argument token scanners for `NOM Base 1.0.0`.

use crate::nom_base::model::{
    is_forbidden_nom_scalar, ArgumentToken, NomBaseError, NomBaseErrorCode, SourceSpan,
    MAX_ARGS_PER_STMT, MAX_IDENTIFIER_LENGTH, MAX_TOKEN_BYTES,
};
use crate::{is_valid_block_id, is_valid_directive_name, is_valid_entity_id, NomUtcTimestamp};

/// Decoded single physical statement line with 1-based coordinates.
pub(super) enum ParsedLine {
    /// Blank or `#`-comment-only line.
    Empty,
    /// Closing `}` line.
    CloseBrace { column: usize, line: usize },
    /// Opening block header `<directive> [<arg>...] {`.
    OpenBlock {
        args: Vec<SpannedArg>,
        directive: String,
        directive_column: usize,
        line: usize,
    },
    /// Field statement `<directive> <arg1> [<arg2> ...]`.
    Field {
        args: Vec<SpannedArg>,
        directive: String,
        directive_column: usize,
        line: usize,
    },
}

/// Argument token paired with its 1-based UTF-8 byte column.
pub(super) struct SpannedArg {
    /// One-based UTF-8 byte column where the token started.
    pub(super) column: usize,
    /// Lexical argument value.
    pub(super) token: ArgumentToken,
}

/// Computes 1-based `(line, column)` for a byte offset inside a partially valid UTF-8 buffer.
pub(super) fn line_column_at_byte(bytes: &[u8], offset: usize) -> (usize, usize) {
    let prefix = &bytes[..offset.min(bytes.len())];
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

/// Extracts the current physical line ending at `\n`, `\r\n`, or `EOF`, leaving standalone `\r` for lexing.
pub(super) fn slice_physical_line(input: &str, start: usize) -> (&str, usize, bool) {
    let bytes = input.as_bytes();
    let mut index = start;
    while index < bytes.len() {
        match bytes[index] {
            b'\n' => return (&input[start..index], index + 1, true),
            b'\r' => {
                if bytes.get(index + 1) == Some(&b'\n') {
                    return (&input[start..index], index + 2, true);
                }
                return (&input[start..=index], index + 1, false);
            }
            _ => index += 1,
        }
    }
    (&input[start..], bytes.len(), false)
}

/// Lexes a single physical line (without line terminator) into a [`ParsedLine`].
pub(super) fn lex_physical_line(
    line: &str,
    line_number: usize,
) -> Result<ParsedLine, NomBaseError> {
    let bytes = line.as_bytes();
    let mut index = skip_horizontal_ws(bytes, 0);
    if index >= bytes.len() {
        return Ok(ParsedLine::Empty);
    }

    match bytes[index] {
        b'#' => {
            validate_comment_tail(line, index, line_number)?;
            return Ok(ParsedLine::Empty);
        }
        b'}' => {
            let column = index + 1;
            validate_trailing_ws_and_comment(line, index + 1, line_number)?;
            return Ok(ParsedLine::CloseBrace {
                column,
                line: line_number,
            });
        }
        b'{' | b'"' => {
            return Err(NomBaseError::new(
                NomBaseErrorCode::InvalidDirectiveName,
                line_number,
                index + 1,
            ));
        }
        b'\r' => {
            return Err(NomBaseError::new(
                NomBaseErrorCode::UnexpectedToken,
                line_number,
                index + 1,
            ));
        }
        byte if byte >= 0x80 || !(0x21..=0x7E).contains(&byte) => {
            return Err(NomBaseError::new(
                NomBaseErrorCode::UnexpectedToken,
                line_number,
                index + 1,
            ));
        }
        _ => {}
    }

    let directive_start = index;
    let (directive, after_directive) = scan_directive_name(line, directive_start, line_number)?;
    index = after_directive;

    if index < bytes.len() && bytes[index] == b'{' {
        return Err(NomBaseError::new(
            NomBaseErrorCode::InvalidBlockHeader,
            line_number,
            index + 1,
        ));
    }

    let (args, is_open_block) = scan_statement_tail(line, index, line_number)?;
    if is_open_block {
        Ok(ParsedLine::OpenBlock {
            args,
            directive,
            directive_column: directive_start + 1,
            line: line_number,
        })
    } else {
        Ok(ParsedLine::Field {
            args,
            directive,
            directive_column: directive_start + 1,
            line: line_number,
        })
    }
}

/// Scans and validates the leading `<directive_name>` token of a statement line.
fn scan_directive_name(
    line: &str,
    start: usize,
    line_number: usize,
) -> Result<(String, usize), NomBaseError> {
    let bytes = line.as_bytes();
    let mut index = start;
    while index < bytes.len() {
        let byte = bytes[index];
        if matches!(byte, b' ' | b'\t' | b'#' | b'{') {
            break;
        }
        if matches!(byte, b'"' | b'}') || byte >= 0x80 || !(0x21..=0x7E).contains(&byte) {
            return Err(NomBaseError::new(
                NomBaseErrorCode::UnexpectedToken,
                line_number,
                index + 1,
            ));
        }
        index += 1;
    }

    let word = &line[start..index];
    if word.len() > MAX_IDENTIFIER_LENGTH {
        return Err(NomBaseError::new(
            NomBaseErrorCode::LimitExceeded,
            line_number,
            start + 1,
        ));
    }
    if !is_valid_directive_name(word) {
        return Err(NomBaseError::new(
            NomBaseErrorCode::InvalidDirectiveName,
            line_number,
            start + 1,
        ));
    }
    Ok((word.to_owned(), index))
}

/// Scans argument tokens after `<directive_name>` up to optional `{`, `#`, or end of line.
fn scan_statement_tail(
    line: &str,
    start: usize,
    line_number: usize,
) -> Result<(Vec<SpannedArg>, bool), NomBaseError> {
    let bytes = line.as_bytes();
    let mut index = start;
    let mut args = Vec::new();

    while index < bytes.len() {
        let before_ws = index;
        index = skip_horizontal_ws(bytes, index);
        if index >= bytes.len() {
            break;
        }
        match bytes[index] {
            b'#' => {
                validate_comment_tail(line, index, line_number)?;
                return Ok((args, false));
            }
            b'{' => {
                if index == before_ws {
                    return Err(NomBaseError::new(
                        NomBaseErrorCode::InvalidBlockHeader,
                        line_number,
                        index + 1,
                    ));
                }
                validate_trailing_ws_and_comment(line, index + 1, line_number)?;
                return Ok((args, true));
            }
            b'}' => {
                return Err(NomBaseError::new(
                    NomBaseErrorCode::UnexpectedToken,
                    line_number,
                    index + 1,
                ));
            }
            b'"' => {
                if index == before_ws {
                    return Err(NomBaseError::new(
                        NomBaseErrorCode::UnexpectedToken,
                        line_number,
                        index + 1,
                    ));
                }
                if args.len() >= MAX_ARGS_PER_STMT {
                    return Err(NomBaseError::new(
                        NomBaseErrorCode::LimitExceeded,
                        line_number,
                        index + 1,
                    ));
                }
                let (decoded, next) = scan_quoted_string(line, index, line_number)?;
                args.push(SpannedArg {
                    column: index + 1,
                    token: ArgumentToken::QuotedString(decoded),
                });
                index = next;
            }
            byte if (0x21..=0x7E).contains(&byte) => {
                if args.len() >= MAX_ARGS_PER_STMT {
                    return Err(NomBaseError::new(
                        NomBaseErrorCode::LimitExceeded,
                        line_number,
                        index + 1,
                    ));
                }
                let (word, next) = scan_bare_word(line, index, line_number)?;
                args.push(SpannedArg {
                    column: index + 1,
                    token: ArgumentToken::BareWord(word),
                });
                index = next;
            }
            _ => {
                return Err(NomBaseError::new(
                    NomBaseErrorCode::UnexpectedToken,
                    line_number,
                    index + 1,
                ));
            }
        }
    }

    Ok((args, false))
}

/// Scans one `BareWord` token, validating `MAX_TOKEN_BYTES` and forbidden attached quotes or controls.
fn scan_bare_word(
    line: &str,
    start: usize,
    line_number: usize,
) -> Result<(String, usize), NomBaseError> {
    let bytes = line.as_bytes();
    let mut index = start;
    while index < bytes.len() {
        let byte = bytes[index];
        if matches!(byte, b' ' | b'\t' | b'#') {
            break;
        }
        if byte == b'{' {
            return Err(NomBaseError::new(
                NomBaseErrorCode::InvalidBlockHeader,
                line_number,
                index + 1,
            ));
        }
        if matches!(byte, b'"' | b'}') || byte >= 0x80 || !(0x21..=0x7E).contains(&byte) {
            return Err(NomBaseError::new(
                NomBaseErrorCode::UnexpectedToken,
                line_number,
                index + 1,
            ));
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
    Ok((line[start..index].to_owned(), index))
}

/// Scans one double-quoted string `"..."`, decoding exact 5 escapes and enforcing `NOM-LEX-001`.
fn scan_quoted_string(
    line: &str,
    start: usize,
    line_number: usize,
) -> Result<(String, usize), NomBaseError> {
    let mut decoded = String::new();
    let mut chars = line[start + 1..].char_indices();

    while let Some((rel_idx, scalar)) = chars.next() {
        let abs_idx = start + 1 + rel_idx;
        if abs_idx - start + scalar.len_utf8() > MAX_TOKEN_BYTES {
            return Err(NomBaseError::new(
                NomBaseErrorCode::LimitExceeded,
                line_number,
                start + 1,
            ));
        }
        match scalar {
            '"' => {
                let after_quote = abs_idx + 1;
                if let Some(&next_byte) = line.as_bytes().get(after_quote) {
                    if !matches!(next_byte, b' ' | b'\t' | b'#') {
                        return Err(NomBaseError::new(
                            NomBaseErrorCode::UnexpectedToken,
                            line_number,
                            after_quote + 1,
                        ));
                    }
                }
                return Ok((decoded, after_quote));
            }
            '\r' | '\n' => {
                return Err(NomBaseError::new(
                    NomBaseErrorCode::UnterminatedString,
                    line_number,
                    abs_idx + 1,
                ));
            }
            '\\' => {
                let Some((esc_rel, escaped)) = chars.next() else {
                    return Err(NomBaseError::new(
                        NomBaseErrorCode::UnterminatedString,
                        line_number,
                        line.len() + 1,
                    ));
                };
                let esc_abs = start + 1 + esc_rel;
                if esc_abs - start + escaped.len_utf8() > MAX_TOKEN_BYTES {
                    return Err(NomBaseError::new(
                        NomBaseErrorCode::LimitExceeded,
                        line_number,
                        start + 1,
                    ));
                }
                let mapped = decode_escape_char(escaped, line_number, abs_idx + 1, esc_abs + 1)?;
                decoded.push(mapped);
            }
            other if is_forbidden_nom_scalar(other) => {
                return Err(NomBaseError::new(
                    NomBaseErrorCode::UnexpectedToken,
                    line_number,
                    abs_idx + 1,
                ));
            }
            other => decoded.push(other),
        }
    }

    Err(NomBaseError::new(
        NomBaseErrorCode::UnterminatedString,
        line_number,
        line.len() + 1,
    ))
}

/// Decodes one escape character following `\` inside a `NOM Base 1.0.0` double-quoted string.
fn decode_escape_char(
    escaped: char,
    line_number: usize,
    backslash_col: usize,
    escaped_col: usize,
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
            escaped_col,
        )),
        _ => Err(NomBaseError::new(
            NomBaseErrorCode::InvalidEscapeSequence,
            line_number,
            backslash_col,
        )),
    }
}

/// Validates that only horizontal whitespace and an optional `#` comment follow `{` or `}`.
fn validate_trailing_ws_and_comment(
    line: &str,
    start: usize,
    line_number: usize,
) -> Result<(), NomBaseError> {
    let bytes = line.as_bytes();
    let index = skip_horizontal_ws(bytes, start);
    if index >= bytes.len() {
        return Ok(());
    }
    if bytes[index] == b'#' {
        return validate_comment_tail(line, index, line_number);
    }
    Err(NomBaseError::new(
        NomBaseErrorCode::UnexpectedToken,
        line_number,
        index + 1,
    ))
}

/// Validates every scalar inside a `#` comment against `NOM-LEX-001` and standalone `CR`.
fn validate_comment_tail(
    line: &str,
    hash_index: usize,
    line_number: usize,
) -> Result<(), NomBaseError> {
    for (rel_idx, scalar) in line[hash_index..].char_indices() {
        if scalar == '\r' || is_forbidden_nom_scalar(scalar) {
            return Err(NomBaseError::new(
                NomBaseErrorCode::UnexpectedToken,
                line_number,
                hash_index + rel_idx + 1,
            ));
        }
    }
    Ok(())
}

/// Advances past ASCII spaces (`0x20`) and horizontal tabs (`0x09`).
fn skip_horizontal_ws(bytes: &[u8], mut index: usize) -> usize {
    while index < bytes.len() && matches!(bytes[index], b' ' | b'\t') {
        index += 1;
    }
    index
}

/// Parses an unquoted 10-char Base62 `<entity_id>` header argument.
pub(super) fn parse_entity_id_arg(arg: &SpannedArg, line: usize) -> Result<String, NomBaseError> {
    let ArgumentToken::BareWord(raw) = &arg.token else {
        return Err(NomBaseError::new(
            NomBaseErrorCode::InvalidIdentifier,
            line,
            arg.column,
        ));
    };
    if !is_valid_entity_id(raw) {
        return Err(NomBaseError::new(
            NomBaseErrorCode::InvalidIdentifier,
            line,
            arg.column,
        ));
    }
    Ok(raw.clone())
}

/// Parses an unquoted safe-ASCII `<block_id>` header or `deleted` argument.
pub(super) fn parse_block_id_arg(arg: &SpannedArg, line: usize) -> Result<String, NomBaseError> {
    let ArgumentToken::BareWord(raw) = &arg.token else {
        return Err(NomBaseError::new(
            NomBaseErrorCode::InvalidIdentifier,
            line,
            arg.column,
        ));
    };
    if raw.len() > MAX_IDENTIFIER_LENGTH {
        return Err(NomBaseError::new(
            NomBaseErrorCode::LimitExceeded,
            line,
            arg.column,
        ));
    }
    if !is_valid_block_id(raw) {
        return Err(NomBaseError::new(
            NomBaseErrorCode::InvalidIdentifier,
            line,
            arg.column,
        ));
    }
    Ok(raw.clone())
}

/// Parses an unquoted strict 20-byte `NOM-TYPE-001` UTC timestamp argument.
pub(super) fn parse_timestamp_arg(
    arg: &SpannedArg,
    line: usize,
) -> Result<NomUtcTimestamp, NomBaseError> {
    let ArgumentToken::BareWord(raw) = &arg.token else {
        return Err(NomBaseError::new(
            NomBaseErrorCode::InvalidTimestamp,
            line,
            arg.column,
        ));
    };
    NomUtcTimestamp::parse_strict(raw)
        .ok_or_else(|| NomBaseError::new(NomBaseErrorCode::InvalidTimestamp, line, arg.column))
}

/// Splits parsed [`SpannedArg`] items into parallel argument tokens and 1-based source spans.
pub(super) fn split_spanned_args(
    args: Vec<SpannedArg>,
    line: usize,
) -> (Vec<ArgumentToken>, Vec<SourceSpan>) {
    let mut tokens = Vec::with_capacity(args.len());
    let mut spans = Vec::with_capacity(args.len());
    for item in args {
        tokens.push(item.token);
        spans.push(SourceSpan {
            column: item.column,
            line,
        });
    }
    (tokens, spans)
}
