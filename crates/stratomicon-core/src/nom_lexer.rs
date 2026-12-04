// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Single-pass quote-aware and comment-aware lexer for `.nom` documents.

use crate::error::CoreError;
use crate::nom_diagnostic::SourceSpan;

/// Maximum permitted raw byte length of a single `.nom` file (1 MiB).
pub const MAX_NOM_FILE_BYTES: usize = 1_048_576;

/// Maximum permitted byte length of a single bare or quoted `.nom` token (64 KiB).
pub const MAX_TOKEN_BYTES: usize = 65_536;

/// Lexical failure pairing a typed [`CoreError`] with the offending byte [`SourceSpan`].
#[derive(Debug)]
pub(crate) struct LexError {
    /// Typed domain error describing the lexical failure.
    pub error: CoreError,
    /// Offending UTF-8 byte range in the source text.
    pub span: SourceSpan,
}

/// Lexed token carrying its one-based source line number and exact byte span.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Token {
    /// Lexical token category and payload.
    pub kind: TokenKind,
    /// One-based line number where the token started.
    pub line: usize,
    /// Inclusive-start, exclusive-end UTF-8 byte span in the source text.
    pub(crate) span: SourceSpan,
}

/// Lexical token kinds emitted by [`tokenize_nom_with_spans`].
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum TokenKind {
    /// Unquoted identifier, boolean, or unsigned integer token.
    Bare(String),
    /// Opening block brace `{`.
    LeftBrace,
    /// Line-break statement terminator (`\n` or `\r\n`).
    Newline,
    /// Double-quoted string literal with escape sequences decoded.
    Quoted(String),
    /// Closing block brace `}`.
    RightBrace,
}

/// Internal single-pass `.nom` lexer cursor.
struct NomLexer<'a> {
    bytes: &'a [u8],
    last_emitted_newline: bool,
    line: usize,
    offset: usize,
    source: &'a str,
}

impl<'a> NomLexer<'a> {
    /// Creates a new lexer cursor positioned at the start of `source`.
    const fn new(source: &'a str) -> Self {
        Self {
            bytes: source.as_bytes(),
            last_emitted_newline: true,
            line: 1,
            offset: 0,
            source,
        }
    }

    /// Appends one decoded character or UTF-8 scalar from a quoted literal into `buffer`.
    fn append_quoted_step(
        &mut self,
        buffer: &mut String,
        quote_start: usize,
        start_line: usize,
    ) -> Result<(), LexError> {
        let byte = self.bytes[self.offset];
        if byte == b'\\' {
            let escape_start = self.offset;
            self.offset += 1;
            let decoded = self.read_escape_character(escape_start, start_line)?;
            push_bounded_char(buffer, decoded, quote_start, self.offset)?;
            return Ok(());
        }
        if byte < 0x20 || byte == 0x7F {
            let error_span = if byte == b'\n' || byte == b'\r' {
                SourceSpan::new(quote_start, self.offset.max(quote_start + 1))
            } else {
                SourceSpan::new(self.offset, self.offset + 1)
            };
            return Err(LexError {
                error: CoreError::NomControlCharacter { line: start_line },
                span: error_span,
            });
        }

        let Some(character) = self
            .source
            .get(self.offset..)
            .and_then(|slice| slice.chars().next())
        else {
            return Err(LexError {
                error: CoreError::NomUnterminatedString { line: start_line },
                span: SourceSpan::new(quote_start, self.bytes.len()),
            });
        };
        let char_end = self.offset + character.len_utf8();
        push_bounded_char(buffer, character, quote_start, char_end)?;
        self.offset = char_end;
        Ok(())
    }

    /// Advances past an LF or CRLF line break and returns a coalesced [`TokenKind::Newline`].
    fn consume_newline(&mut self, byte_width: usize) -> Token {
        let start = self.offset;
        let line = self.line;
        self.offset += byte_width;
        self.line += 1;
        self.last_emitted_newline = true;
        Token {
            kind: TokenKind::Newline,
            line,
            span: SourceSpan::new(start, self.offset),
        }
    }

    /// Scans one bare token consisting of ASCII `[A-Za-z0-9_-]`.
    fn read_bare_token(&mut self) -> Result<Token, LexError> {
        let start = self.offset;
        let line = self.line;

        while self.offset < self.bytes.len() && is_bare_byte(self.bytes[self.offset]) {
            if self.offset - start >= MAX_TOKEN_BYTES {
                return Err(LexError {
                    error: CoreError::NomTokenTooLong {
                        max_length: MAX_TOKEN_BYTES,
                    },
                    span: SourceSpan::new(start, self.offset + 1),
                });
            }
            self.offset += 1;
        }

        let lexeme = self.source[start..self.offset].to_owned();
        Ok(Token {
            kind: TokenKind::Bare(lexeme),
            line,
            span: SourceSpan::new(start, self.offset),
        })
    }

    /// Reads one escape sequence following `\` inside a quoted string.
    fn read_escape_character(
        &mut self,
        escape_start: usize,
        start_line: usize,
    ) -> Result<char, LexError> {
        if self.offset >= self.bytes.len() {
            return Err(LexError {
                error: CoreError::NomUnterminatedString { line: start_line },
                span: SourceSpan::new(escape_start, self.bytes.len()),
            });
        }
        let escaped = self.bytes[self.offset];
        self.offset += 1;
        match escaped {
            b'\\' => Ok('\\'),
            b'"' => Ok('"'),
            b'n' => Ok('\n'),
            b'r' => Ok('\r'),
            b't' => Ok('\t'),
            _ => Err(LexError {
                error: CoreError::NomInvalidEscape { line: start_line },
                span: SourceSpan::new(escape_start, self.offset),
            }),
        }
    }

    /// Scans the next token from the current cursor position.
    fn read_next_token(&mut self) -> Result<Option<Token>, LexError> {
        self.skip_trivia();
        if self.offset >= self.bytes.len() {
            return Ok(None);
        }

        let start = self.offset;
        let byte = self.bytes[start];
        let line = self.line;
        match byte {
            b'\r' if self.bytes.get(start + 1) == Some(&b'\n') => Ok(Some(self.consume_newline(2))),
            b'\n' => Ok(Some(self.consume_newline(1))),
            b'{' => {
                self.offset += 1;
                self.last_emitted_newline = false;
                Ok(Some(Token {
                    kind: TokenKind::LeftBrace,
                    line,
                    span: SourceSpan::new(start, self.offset),
                }))
            }
            b'}' => {
                self.offset += 1;
                self.last_emitted_newline = false;
                Ok(Some(Token {
                    kind: TokenKind::RightBrace,
                    line,
                    span: SourceSpan::new(start, self.offset),
                }))
            }
            b'"' => {
                self.last_emitted_newline = false;
                self.read_quoted_token().map(Some)
            }
            _ if is_bare_byte(byte) => {
                self.last_emitted_newline = false;
                self.read_bare_token().map(Some)
            }
            _ => Err(LexError {
                error: CoreError::NomUnexpectedToken { line },
                span: self.unexpected_token_span(start),
            }),
        }
    }

    /// Scans one double-quoted string literal with escape decoding and control-byte checks.
    fn read_quoted_token(&mut self) -> Result<Token, LexError> {
        let quote_start = self.offset;
        let start_line = self.line;
        self.offset += 1;
        let mut buffer = String::new();

        while self.offset < self.bytes.len() {
            let byte = self.bytes[self.offset];
            if byte == b'"' {
                self.offset += 1;
                return Ok(Token {
                    kind: TokenKind::Quoted(buffer),
                    line: start_line,
                    span: SourceSpan::new(quote_start, self.offset),
                });
            }
            self.append_quoted_step(&mut buffer, quote_start, start_line)?;
        }

        Err(LexError {
            error: CoreError::NomUnterminatedString { line: start_line },
            span: SourceSpan::new(quote_start, self.bytes.len()),
        })
    }

    /// Consumes a `#` line comment up to (not including) the line break.
    fn skip_comment(&mut self) {
        while self.offset < self.bytes.len() && self.bytes[self.offset] != b'\n' {
            self.offset += 1;
        }
    }

    /// Consumes one trivia step (horizontal whitespace, comment, or redundant line break).
    fn skip_one_trivia_step(&mut self) -> bool {
        let Some(&byte) = self.bytes.get(self.offset) else {
            return false;
        };
        match byte {
            b' ' | b'\t' => {
                self.offset += 1;
                true
            }
            b'\r'
                if self.last_emitted_newline && self.bytes.get(self.offset + 1) == Some(&b'\n') =>
            {
                self.offset += 2;
                self.line += 1;
                true
            }
            b'\n' if self.last_emitted_newline => {
                self.offset += 1;
                self.line += 1;
                true
            }
            b'#' => {
                self.skip_comment();
                true
            }
            _ => false,
        }
    }

    /// Consumes horizontal whitespace, `#` comments, and redundant line breaks.
    fn skip_trivia(&mut self) {
        while self.skip_one_trivia_step() {}
    }

    /// Computes a crisp span for an unexpected lexical token starting at `start`.
    fn unexpected_token_span(&self, start: usize) -> SourceSpan {
        let byte = self.bytes[start];
        if byte == b';' || byte == b'\r' {
            return SourceSpan::new(start, start + 1);
        }
        let mut end = start;
        while end < self.bytes.len() {
            let current = self.bytes[end];
            if matches!(
                current,
                b' ' | b'\t' | b'\n' | b'\r' | b'{' | b'}' | b'"' | b'#' | b';'
            ) {
                break;
            }
            let Some(character) = self
                .source
                .get(end..)
                .and_then(|slice| slice.chars().next())
            else {
                break;
            };
            end += character.len_utf8();
        }
        SourceSpan::new(start, end.max(start + 1))
    }
}

/// Scans a raw `.nom` UTF-8 string into tokens preserving exact [`SourceSpan`]s on errors.
pub(crate) fn tokenize_nom_with_spans(source: &str) -> Result<Vec<Token>, LexError> {
    if source.len() > MAX_NOM_FILE_BYTES {
        return Err(LexError {
            error: CoreError::NomFileTooLarge {
                length: source.len(),
                max_length: MAX_NOM_FILE_BYTES,
            },
            span: SourceSpan::new(MAX_NOM_FILE_BYTES.min(source.len()), source.len()),
        });
    }

    let mut lexer = NomLexer::new(source);
    let mut tokens = Vec::new();

    while let Some(token) = lexer.read_next_token()? {
        tokens.push(token);
    }

    Ok(tokens)
}

/// Returns true when `byte` is permitted inside an unquoted bare `.nom` token.
const fn is_bare_byte(byte: u8) -> bool {
    byte.is_ascii_alphanumeric() || byte == b'_' || byte == b'-'
}

/// Appends `character` to `buffer` only when doing so stays within [`MAX_TOKEN_BYTES`].
fn push_bounded_char(
    buffer: &mut String,
    character: char,
    token_start: usize,
    token_end: usize,
) -> Result<(), LexError> {
    if buffer.len() + character.len_utf8() > MAX_TOKEN_BYTES {
        return Err(LexError {
            error: CoreError::NomTokenTooLong {
                max_length: MAX_TOKEN_BYTES,
            },
            span: SourceSpan::new(token_start, token_end),
        });
    }
    buffer.push(character);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn lexer_scans_blocks_comments_escapes_and_crlf() {
        let source = "# Leading comment\r\n\r\ndocument \"doc-1\" {\r\n    title \"Line 1\\n\\\"Quoted\\\" \\\\ \\t\\r;\" # trailing comment\r\n\r\n    item true \"x\"\r\n}\r\n";
        let tokens = tokenize_nom_with_spans(source).expect("valid source must lex");

        let kinds_and_lines: Vec<(TokenKind, usize)> = tokens
            .iter()
            .map(|token| (token.kind.clone(), token.line))
            .collect();
        assert_eq!(
            kinds_and_lines,
            vec![
                (TokenKind::Bare("document".into()), 3),
                (TokenKind::Quoted("doc-1".into()), 3),
                (TokenKind::LeftBrace, 3),
                (TokenKind::Newline, 3),
                (TokenKind::Bare("title".into()), 4),
                (TokenKind::Quoted("Line 1\n\"Quoted\" \\ \t\r;".into()), 4),
                (TokenKind::Newline, 4),
                (TokenKind::Bare("item".into()), 6),
                (TokenKind::Bare("true".into()), 6),
                (TokenKind::Quoted("x".into()), 6),
                (TokenKind::Newline, 6),
                (TokenKind::RightBrace, 7),
                (TokenKind::Newline, 7),
            ]
        );
        assert_eq!(
            &source[tokens[0].span.start..tokens[0].span.end],
            "document"
        );
        assert_eq!(
            &source[tokens[1].span.start..tokens[1].span.end],
            "\"doc-1\""
        );
    }

    #[test]
    fn lexer_rejects_semicolons_unterminated_strings_bad_escapes_and_control_bytes() {
        let unterminated = "title \"unterminated";
        let unterminated_err =
            tokenize_nom_with_spans(unterminated).expect_err("unterminated must fail");
        assert!(matches!(
            unterminated_err.error,
            CoreError::NomUnterminatedString { line: 1 }
        ));
        assert_eq!(
            &unterminated[unterminated_err.span.start..unterminated_err.span.end],
            "\"unterminated"
        );

        let bad_escape = "title \"bad\\qescape\"";
        let escape_err = tokenize_nom_with_spans(bad_escape).expect_err("bad escape must fail");
        assert!(matches!(
            escape_err.error,
            CoreError::NomInvalidEscape { line: 1 }
        ));
        assert_eq!(
            &bad_escape[escape_err.span.start..escape_err.span.end],
            "\\q"
        );

        let raw_newline = "title \"raw\nnewline\"";
        let newline_err =
            tokenize_nom_with_spans(raw_newline).expect_err("raw newline in quote must fail");
        assert!(matches!(
            newline_err.error,
            CoreError::NomControlCharacter { line: 1 }
        ));
        assert_eq!(
            &raw_newline[newline_err.span.start..newline_err.span.end],
            "\"raw"
        );

        assert!(matches!(
            tokenize_nom_with_spans("title \"raw\0null\"").map_err(|err| err.error),
            Err(CoreError::NomControlCharacter { line: 1 })
        ));

        let invalid_tok = "title $invalid";
        let tok_err = tokenize_nom_with_spans(invalid_tok).expect_err("$invalid must fail");
        assert!(matches!(
            tok_err.error,
            CoreError::NomUnexpectedToken { line: 1 }
        ));
        assert_eq!(
            &invalid_tok[tok_err.span.start..tok_err.span.end],
            "$invalid"
        );

        let semi = "title \"no semicolons\";";
        let semi_err = tokenize_nom_with_spans(semi).expect_err("semicolon must fail");
        assert!(matches!(
            semi_err.error,
            CoreError::NomUnexpectedToken { line: 1 }
        ));
        assert_eq!(&semi[semi_err.span.start..semi_err.span.end], ";");

        assert!(matches!(
            tokenize_nom_with_spans("title \"bare cr\"\rkind \"note\"").map_err(|err| err.error),
            Err(CoreError::NomUnexpectedToken { line: 1 })
        ));
    }

    #[test]
    fn lexer_enforces_exact_file_and_token_size_bounds() {
        let exact_token = "a".repeat(MAX_TOKEN_BYTES);
        let over_token = "a".repeat(MAX_TOKEN_BYTES + 1);
        assert!(tokenize_nom_with_spans(&exact_token).is_ok());
        assert!(matches!(
            tokenize_nom_with_spans(&over_token).map_err(|err| err.error),
            Err(CoreError::NomTokenTooLong { max_length }) if max_length == MAX_TOKEN_BYTES
        ));

        let exact_file = " ".repeat(MAX_NOM_FILE_BYTES);
        let over_file = " ".repeat(MAX_NOM_FILE_BYTES + 1);
        assert!(tokenize_nom_with_spans(&exact_file).is_ok());
        assert_eq!(
            tokenize_nom_with_spans(&"\n".repeat(MAX_NOM_FILE_BYTES))
                .expect("blank lines must coalesce"),
            Vec::new()
        );
        assert!(matches!(
            tokenize_nom_with_spans(&over_file).map_err(|err| err.error),
            Err(CoreError::NomFileTooLarge { length, max_length })
                if length == MAX_NOM_FILE_BYTES + 1 && max_length == MAX_NOM_FILE_BYTES
        ));
    }
}
