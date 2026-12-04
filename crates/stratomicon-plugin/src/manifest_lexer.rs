// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Single-pass quote-aware and comment-aware lexer for `plugin.nom` manifests.
//!
//! Follows the Draft v0.1 `.nom` lexical grammar (`#` line comments, `{`, `}`,
//! newline-terminated statements without semicolons, double-quoted strings with
//! `\\`, `\"`, `\n`, `\r`, `\t`, and bare ASCII tokens).

use crate::error::PluginError;

/// Maximum permitted raw byte length of a single `plugin.nom` manifest (256 KiB).
pub const MAX_MANIFEST_BYTES: usize = 262_144;

/// Maximum permitted byte length of a single bare or quoted manifest token (16 KiB).
pub const MAX_MANIFEST_TOKEN_BYTES: usize = 16_384;

/// Lexed manifest token carrying its one-based source line number.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ManifestToken {
    /// Lexical token category and decoded payload.
    pub kind: ManifestTokenKind,
    /// One-based line number where the token started.
    pub line: usize,
}

/// Lexical token kinds emitted by [`tokenize_manifest`].
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum ManifestTokenKind {
    /// Unquoted keyword, boolean, or unsigned integer token.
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

/// Internal single-pass cursor over a `plugin.nom` UTF-8 string.
struct ManifestLexer<'a> {
    bytes: &'a [u8],
    last_emitted_newline: bool,
    line: usize,
    offset: usize,
    source: &'a str,
}

impl<'a> ManifestLexer<'a> {
    /// Creates a new lexer cursor positioned at byte zero.
    const fn new(source: &'a str) -> Self {
        Self {
            bytes: source.as_bytes(),
            last_emitted_newline: true,
            line: 1,
            offset: 0,
            source,
        }
    }

    /// Appends one decoded escape or UTF-8 scalar from a quoted string into `buffer`.
    fn append_quoted_step(
        &mut self,
        buffer: &mut String,
        start_line: usize,
    ) -> Result<(), PluginError> {
        let byte = self.bytes[self.offset];
        if byte == b'\\' {
            self.offset += 1;
            let decoded = self.read_escape_character(start_line)?;
            push_bounded_char(buffer, decoded)?;
            return Ok(());
        }
        if byte < 0x20 || byte == 0x7F {
            return Err(PluginError::ManifestControlCharacter { line: start_line });
        }

        let Some(character) = self
            .source
            .get(self.offset..)
            .and_then(|slice| slice.chars().next())
        else {
            return Err(PluginError::ManifestUnterminatedString { line: start_line });
        };
        push_bounded_char(buffer, character)?;
        self.offset += character.len_utf8();
        Ok(())
    }

    /// Advances past an LF or CRLF line break and returns a coalesced [`ManifestTokenKind::Newline`].
    fn consume_newline(&mut self, byte_width: usize) -> ManifestToken {
        let line = self.line;
        self.offset += byte_width;
        self.line += 1;
        self.last_emitted_newline = true;
        ManifestToken {
            kind: ManifestTokenKind::Newline,
            line,
        }
    }

    /// Scans one bare token consisting of ASCII `[A-Za-z0-9_-]`.
    fn read_bare_token(&mut self) -> Result<ManifestToken, PluginError> {
        let start = self.offset;
        let line = self.line;

        while self.offset < self.bytes.len() && is_bare_byte(self.bytes[self.offset]) {
            if self.offset - start >= MAX_MANIFEST_TOKEN_BYTES {
                return Err(PluginError::ManifestTokenTooLong {
                    max_length: MAX_MANIFEST_TOKEN_BYTES,
                });
            }
            self.offset += 1;
        }

        let lexeme = self.source[start..self.offset].to_owned();
        Ok(ManifestToken {
            kind: ManifestTokenKind::Bare(lexeme),
            line,
        })
    }

    /// Reads one escape sequence following `\` inside a quoted string.
    fn read_escape_character(&mut self, start_line: usize) -> Result<char, PluginError> {
        if self.offset >= self.bytes.len() {
            return Err(PluginError::ManifestUnterminatedString { line: start_line });
        }
        let escaped = self.bytes[self.offset];
        self.offset += 1;
        match escaped {
            b'\\' => Ok('\\'),
            b'"' => Ok('"'),
            b'n' => Ok('\n'),
            b'r' => Ok('\r'),
            b't' => Ok('\t'),
            _ => Err(PluginError::ManifestInvalidEscape { line: start_line }),
        }
    }

    /// Scans the next token from the current cursor position.
    fn read_next_token(&mut self) -> Result<Option<ManifestToken>, PluginError> {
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
                Ok(Some(ManifestToken {
                    kind: ManifestTokenKind::LeftBrace,
                    line,
                }))
            }
            b'}' => {
                self.offset += 1;
                self.last_emitted_newline = false;
                Ok(Some(ManifestToken {
                    kind: ManifestTokenKind::RightBrace,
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
            _ => Err(PluginError::ManifestUnexpectedToken { line }),
        }
    }

    /// Scans one double-quoted string literal with escape decoding and control-byte checks.
    fn read_quoted_token(&mut self) -> Result<ManifestToken, PluginError> {
        let start_line = self.line;
        self.offset += 1;
        let mut buffer = String::new();

        while self.offset < self.bytes.len() {
            let byte = self.bytes[self.offset];
            if byte == b'"' {
                self.offset += 1;
                return Ok(ManifestToken {
                    kind: ManifestTokenKind::Quoted(buffer),
                    line: start_line,
                });
            }
            self.append_quoted_step(&mut buffer, start_line)?;
        }

        Err(PluginError::ManifestUnterminatedString { line: start_line })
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

/// Scans a raw `plugin.nom` UTF-8 string into tokens in a single `O(N)` pass.
///
/// # Errors
///
/// Returns [`PluginError`] when size limits, string termination, escape rules,
/// control-byte rules, or lexical syntax are violated.
pub fn tokenize_manifest(source: &str) -> Result<Vec<ManifestToken>, PluginError> {
    if source.len() > MAX_MANIFEST_BYTES {
        return Err(PluginError::ManifestFileTooLarge {
            length: source.len(),
            max_length: MAX_MANIFEST_BYTES,
        });
    }

    let mut lexer = ManifestLexer::new(source);
    let mut tokens = Vec::new();
    while let Some(token) = lexer.read_next_token()? {
        tokens.push(token);
    }
    Ok(tokens)
}

/// Returns true when `byte` is permitted inside an unquoted bare manifest token.
const fn is_bare_byte(byte: u8) -> bool {
    byte.is_ascii_alphanumeric() || byte == b'_' || byte == b'-'
}

/// Appends `character` to `buffer` only when staying within [`MAX_MANIFEST_TOKEN_BYTES`].
fn push_bounded_char(buffer: &mut String, character: char) -> Result<(), PluginError> {
    if buffer.len() + character.len_utf8() > MAX_MANIFEST_TOKEN_BYTES {
        return Err(PluginError::ManifestTokenTooLong {
            max_length: MAX_MANIFEST_TOKEN_BYTES,
        });
    }
    buffer.push(character);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn manifest_lexer_scans_comments_escapes_crlf_and_enforces_exact_bounds() {
        let source = "# Header comment\r\nplugin \"pdf\" {\r\n    name \"PDF\\t\\\"viewer\\\";\" # inline\r\n}\r\n";
        let tokens = tokenize_manifest(source).expect("valid manifest must lex");
        assert_eq!(tokens.len(), 9);
        assert_eq!(
            tokens[3],
            ManifestToken {
                kind: ManifestTokenKind::Newline,
                line: 2,
            }
        );
        assert_eq!(
            tokens[5],
            ManifestToken {
                kind: ManifestTokenKind::Quoted("PDF\t\"viewer\";".into()),
                line: 3,
            }
        );
        assert_eq!(
            tokens[6],
            ManifestToken {
                kind: ManifestTokenKind::Newline,
                line: 3,
            }
        );

        let exact_token = "a".repeat(MAX_MANIFEST_TOKEN_BYTES);
        let over_token = "a".repeat(MAX_MANIFEST_TOKEN_BYTES + 1);
        assert!(tokenize_manifest(&exact_token).is_ok());
        assert!(matches!(
            tokenize_manifest(&over_token),
            Err(PluginError::ManifestTokenTooLong { max_length })
                if max_length == MAX_MANIFEST_TOKEN_BYTES
        ));

        let exact_file = " ".repeat(MAX_MANIFEST_BYTES);
        let over_file = " ".repeat(MAX_MANIFEST_BYTES + 1);
        assert!(tokenize_manifest(&exact_file).is_ok());
        assert_eq!(
            tokenize_manifest(&"\n".repeat(MAX_MANIFEST_BYTES)).expect("blank lines must coalesce"),
            Vec::new()
        );
        assert!(matches!(
            tokenize_manifest(&over_file),
            Err(PluginError::ManifestFileTooLarge { length, max_length })
                if length == MAX_MANIFEST_BYTES + 1 && max_length == MAX_MANIFEST_BYTES
        ));
    }

    #[test]
    fn manifest_lexer_rejects_semicolons_bad_escapes_control_bytes_and_unterminated_strings() {
        assert!(matches!(
            tokenize_manifest("name \"unterminated"),
            Err(PluginError::ManifestUnterminatedString { line: 1 })
        ));
        assert!(matches!(
            tokenize_manifest("name \"bad\\x\""),
            Err(PluginError::ManifestInvalidEscape { line: 1 })
        ));
        assert!(matches!(
            tokenize_manifest("name \"bad\0byte\""),
            Err(PluginError::ManifestControlCharacter { line: 1 })
        ));
        assert!(matches!(
            tokenize_manifest("name $bad"),
            Err(PluginError::ManifestUnexpectedToken { line: 1 })
        ));
        assert!(matches!(
            tokenize_manifest("name \"no semicolons\";"),
            Err(PluginError::ManifestUnexpectedToken { line: 1 })
        ));
        assert!(matches!(
            tokenize_manifest("name \"bare cr\"\rversion \"0.1.0\""),
            Err(PluginError::ManifestUnexpectedToken { line: 1 })
        ));
    }
}
