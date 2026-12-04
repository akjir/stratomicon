// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Single-pass quote-aware and comment-aware lexer for `.nom` documents.

use crate::error::CoreError;

/// Maximum permitted raw byte length of a single `.nom` file (1 MiB).
pub const MAX_NOM_FILE_BYTES: usize = 1_048_576;

/// Maximum permitted byte length of a single bare or quoted `.nom` token (64 KiB).
pub const MAX_TOKEN_BYTES: usize = 65_536;

/// Lexed token carrying its one-based source line number.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Token {
    /// Lexical token category and payload.
    pub kind: TokenKind,
    /// One-based line number where the token started.
    pub line: usize,
}

/// Lexical token kinds emitted by [`tokenize_nom`].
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
        start_line: usize,
    ) -> Result<(), CoreError> {
        let byte = self.bytes[self.offset];
        if byte == b'\\' {
            self.offset += 1;
            let decoded = self.read_escape_character(start_line)?;
            push_bounded_char(buffer, decoded)?;
            return Ok(());
        }
        if byte < 0x20 || byte == 0x7F {
            return Err(CoreError::NomControlCharacter { line: start_line });
        }

        let Some(character) = self
            .source
            .get(self.offset..)
            .and_then(|slice| slice.chars().next())
        else {
            return Err(CoreError::NomUnterminatedString { line: start_line });
        };
        push_bounded_char(buffer, character)?;
        self.offset += character.len_utf8();
        Ok(())
    }

    /// Advances past an LF or CRLF line break and returns a coalesced [`TokenKind::Newline`].
    fn consume_newline(&mut self, byte_width: usize) -> Token {
        let line = self.line;
        self.offset += byte_width;
        self.line += 1;
        self.last_emitted_newline = true;
        Token {
            kind: TokenKind::Newline,
            line,
        }
    }

    /// Scans one bare token consisting of ASCII `[A-Za-z0-9_-]`.
    fn read_bare_token(&mut self) -> Result<Token, CoreError> {
        let start = self.offset;
        let line = self.line;

        while self.offset < self.bytes.len() && is_bare_byte(self.bytes[self.offset]) {
            if self.offset - start >= MAX_TOKEN_BYTES {
                return Err(CoreError::NomTokenTooLong {
                    max_length: MAX_TOKEN_BYTES,
                });
            }
            self.offset += 1;
        }

        let lexeme = self.source[start..self.offset].to_owned();
        Ok(Token {
            kind: TokenKind::Bare(lexeme),
            line,
        })
    }

    /// Reads one escape sequence following `\` inside a quoted string.
    fn read_escape_character(&mut self, start_line: usize) -> Result<char, CoreError> {
        if self.offset >= self.bytes.len() {
            return Err(CoreError::NomUnterminatedString { line: start_line });
        }
        let escaped = self.bytes[self.offset];
        self.offset += 1;
        match escaped {
            b'\\' => Ok('\\'),
            b'"' => Ok('"'),
            b'n' => Ok('\n'),
            b'r' => Ok('\r'),
            b't' => Ok('\t'),
            _ => Err(CoreError::NomInvalidEscape { line: start_line }),
        }
    }

    /// Scans the next token from the current cursor position.
    fn read_next_token(&mut self) -> Result<Option<Token>, CoreError> {
        self.skip_trivia();
        if self.offset >= self.bytes.len() {
            return Ok(None);
        }

        let byte = self.bytes[self.offset];
        let line = self.line;
        match byte {
            b'\r' if self.bytes.get(self.offset + 1) == Some(&b'\n') => {
                Ok(Some(self.consume_newline(2)))
            }
            b'\n' => Ok(Some(self.consume_newline(1))),
            b'{' => {
                self.offset += 1;
                self.last_emitted_newline = false;
                Ok(Some(Token {
                    kind: TokenKind::LeftBrace,
                    line,
                }))
            }
            b'}' => {
                self.offset += 1;
                self.last_emitted_newline = false;
                Ok(Some(Token {
                    kind: TokenKind::RightBrace,
                    line,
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
            _ => Err(CoreError::NomUnexpectedToken { line }),
        }
    }

    /// Scans one double-quoted string literal with escape decoding and control-byte checks.
    fn read_quoted_token(&mut self) -> Result<Token, CoreError> {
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
                });
            }
            self.append_quoted_step(&mut buffer, start_line)?;
        }

        Err(CoreError::NomUnterminatedString { line: start_line })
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
}

/// Scans a raw `.nom` UTF-8 string into tokens in a single `O(N)` pass.
///
/// # Errors
///
/// Returns [`CoreError`] when input size, token size, string termination,
/// escape rules, control-character rules, or lexical syntax are violated.
pub fn tokenize_nom(source: &str) -> Result<Vec<Token>, CoreError> {
    if source.len() > MAX_NOM_FILE_BYTES {
        return Err(CoreError::NomFileTooLarge {
            length: source.len(),
            max_length: MAX_NOM_FILE_BYTES,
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
fn push_bounded_char(buffer: &mut String, character: char) -> Result<(), CoreError> {
    if buffer.len() + character.len_utf8() > MAX_TOKEN_BYTES {
        return Err(CoreError::NomTokenTooLong {
            max_length: MAX_TOKEN_BYTES,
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
        let tokens = tokenize_nom(source).expect("valid source must lex");

        assert_eq!(
            tokens,
            vec![
                Token {
                    kind: TokenKind::Bare("document".into()),
                    line: 3,
                },
                Token {
                    kind: TokenKind::Quoted("doc-1".into()),
                    line: 3,
                },
                Token {
                    kind: TokenKind::LeftBrace,
                    line: 3,
                },
                Token {
                    kind: TokenKind::Newline,
                    line: 3,
                },
                Token {
                    kind: TokenKind::Bare("title".into()),
                    line: 4,
                },
                Token {
                    kind: TokenKind::Quoted("Line 1\n\"Quoted\" \\ \t\r;".into()),
                    line: 4,
                },
                Token {
                    kind: TokenKind::Newline,
                    line: 4,
                },
                Token {
                    kind: TokenKind::Bare("item".into()),
                    line: 6,
                },
                Token {
                    kind: TokenKind::Bare("true".into()),
                    line: 6,
                },
                Token {
                    kind: TokenKind::Quoted("x".into()),
                    line: 6,
                },
                Token {
                    kind: TokenKind::Newline,
                    line: 6,
                },
                Token {
                    kind: TokenKind::RightBrace,
                    line: 7,
                },
                Token {
                    kind: TokenKind::Newline,
                    line: 7,
                },
            ]
        );
    }

    #[test]
    fn lexer_rejects_semicolons_unterminated_strings_bad_escapes_and_control_bytes() {
        assert!(matches!(
            tokenize_nom("title \"unterminated"),
            Err(CoreError::NomUnterminatedString { line: 1 })
        ));
        assert!(matches!(
            tokenize_nom("title \"bad\\qescape\""),
            Err(CoreError::NomInvalidEscape { line: 1 })
        ));
        assert!(matches!(
            tokenize_nom("title \"raw\nnewline\""),
            Err(CoreError::NomControlCharacter { line: 1 })
        ));
        assert!(matches!(
            tokenize_nom("title \"raw\0null\""),
            Err(CoreError::NomControlCharacter { line: 1 })
        ));
        assert!(matches!(
            tokenize_nom("title $invalid"),
            Err(CoreError::NomUnexpectedToken { line: 1 })
        ));
        assert!(matches!(
            tokenize_nom("title \"no semicolons\";"),
            Err(CoreError::NomUnexpectedToken { line: 1 })
        ));
        assert!(matches!(
            tokenize_nom("title \"bare cr\"\rkind \"note\""),
            Err(CoreError::NomUnexpectedToken { line: 1 })
        ));
    }

    #[test]
    fn lexer_enforces_exact_file_and_token_size_bounds() {
        let exact_token = "a".repeat(MAX_TOKEN_BYTES);
        let over_token = "a".repeat(MAX_TOKEN_BYTES + 1);
        assert!(tokenize_nom(&exact_token).is_ok());
        assert!(matches!(
            tokenize_nom(&over_token),
            Err(CoreError::NomTokenTooLong { max_length }) if max_length == MAX_TOKEN_BYTES
        ));

        let exact_file = " ".repeat(MAX_NOM_FILE_BYTES);
        let over_file = " ".repeat(MAX_NOM_FILE_BYTES + 1);
        assert!(tokenize_nom(&exact_file).is_ok());
        assert_eq!(
            tokenize_nom(&"\n".repeat(MAX_NOM_FILE_BYTES)).expect("blank lines must coalesce"),
            Vec::new()
        );
        assert!(matches!(
            tokenize_nom(&over_file),
            Err(CoreError::NomFileTooLarge { length, max_length })
                if length == MAX_NOM_FILE_BYTES + 1 && max_length == MAX_NOM_FILE_BYTES
        ));
    }
}
