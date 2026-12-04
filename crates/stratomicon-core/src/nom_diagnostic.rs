// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Structured `.nom` syntax and validation diagnostics with exact UTF-16 source coordinates.

use crate::error::CoreError;

/// Structured `.nom` syntax or validation error with source coordinates for editor highlighting.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct NomDiagnostic {
    /// Stable machine-readable error code matching [`CoreError::code`].
    pub code: String,
    /// One-based exclusive end column in UTF-16 code units.
    pub end_column: usize,
    /// One-based end line number.
    pub end_line: usize,
    /// Exclusive end offset in UTF-16 code units within the raw `.nom` source.
    pub end_offset: usize,
    /// Sanitized Sentence-case human-readable diagnostic message.
    pub message: String,
    /// One-based inclusive start column in UTF-16 code units.
    pub start_column: usize,
    /// One-based start line number.
    pub start_line: usize,
    /// Inclusive start offset in UTF-16 code units within the raw `.nom` source.
    pub start_offset: usize,
}

/// Inclusive-start, exclusive-end UTF-8 byte span within a `.nom` source string.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) struct SourceSpan {
    /// Exclusive end byte offset within the UTF-8 source.
    pub end: usize,
    /// Inclusive start byte offset within the UTF-8 source.
    pub start: usize,
}

impl SourceSpan {
    /// Creates a new byte span ensuring `end >= start`.
    #[must_use]
    pub(crate) const fn new(start: usize, end: usize) -> Self {
        let clamped_end = if end < start { start } else { end };
        Self {
            end: clamped_end,
            start,
        }
    }

    /// Merges two spans into the smallest covering span from earliest start to latest end.
    #[must_use]
    pub(crate) const fn merge(self, other: Self) -> Self {
        let start = if self.start < other.start {
            self.start
        } else {
            other.start
        };
        let end = if self.end > other.end {
            self.end
        } else {
            other.end
        };
        Self { end, start }
    }
}

/// Builds a [`NomDiagnostic`] by mapping a UTF-8 byte [`SourceSpan`] to line, column, and UTF-16 offsets.
#[must_use]
pub(crate) fn build_nom_diagnostic(
    source: &str,
    error: &CoreError,
    span: SourceSpan,
) -> NomDiagnostic {
    let (start_line, start_column, start_offset, end_line, end_column, end_offset) =
        map_span_to_utf16_coordinates(source, span);
    let base_message = error.to_string();
    let message = if base_message.contains("(line ") {
        base_message
    } else {
        format!("{base_message} (line {start_line})")
    };

    NomDiagnostic {
        code: error.code().to_owned(),
        end_column,
        end_line,
        end_offset,
        message,
        start_column,
        start_line,
        start_offset,
    }
}

/// Maps a UTF-8 byte span in `source` to one-based `(line, column)` and UTF-16 offsets in one pass.
fn map_span_to_utf16_coordinates(
    source: &str,
    span: SourceSpan,
) -> (usize, usize, usize, usize, usize, usize) {
    let bytes = source.as_bytes();
    let start_byte = span.start.min(source.len());
    let end_byte = span.end.clamp(start_byte, source.len());

    let mut line: usize = 1;
    let mut column: usize = 1;
    let mut utf16_offset: usize = 0;
    let mut start_position: Option<(usize, usize, usize)> = None;
    let mut end_position: Option<(usize, usize, usize)> = None;

    for (byte_index, character) in source.char_indices() {
        if start_position.is_none() && byte_index >= start_byte {
            start_position = Some((line, column, utf16_offset));
        }
        if end_position.is_none() && byte_index >= end_byte {
            end_position = Some((line, column, utf16_offset));
        }
        if start_position.is_some() && end_position.is_some() {
            break;
        }

        let utf16_width = character.len_utf16();
        utf16_offset = utf16_offset.saturating_add(utf16_width);
        if character == '\n' {
            line = line.saturating_add(1);
            column = 1;
        } else if character == '\r' && bytes.get(byte_index + 1) == Some(&b'\n') {
            // CRLF line terminator advances UTF-16 offset without incrementing visible line column.
        } else {
            column = column.saturating_add(utf16_width);
        }
    }

    let (start_line, start_column, start_offset) =
        start_position.unwrap_or((line, column, utf16_offset));
    let (end_line, end_column, end_offset) = end_position.unwrap_or((line, column, utf16_offset));
    (
        start_line,
        start_column,
        start_offset,
        end_line,
        end_column,
        end_offset,
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn maps_ascii_unicode_and_crlf_spans_to_exact_utf16_coordinates() {
        let source = "document \"äöü\" {\r\n    kind \"bad\"\r\n}\r\n";
        let start = source.find("\"bad\"").expect("bad literal must exist");
        let end = start + "\"bad\"".len();
        let diagnostic = build_nom_diagnostic(
            source,
            &CoreError::NomInvalidValue { line: 2 },
            SourceSpan::new(start, end),
        );

        assert_eq!(diagnostic.code, "nom_invalid_value");
        assert_eq!(diagnostic.start_line, 2);
        assert_eq!(diagnostic.start_column, 10);
        assert_eq!(diagnostic.end_line, 2);
        assert_eq!(diagnostic.end_column, 15);
        assert_eq!(diagnostic.end_offset - diagnostic.start_offset, 5);
        assert!(diagnostic.message.contains("(line 2)"));

        let utf16_units: Vec<u16> = source.encode_utf16().collect();
        let extracted =
            String::from_utf16(&utf16_units[diagnostic.start_offset..diagnostic.end_offset])
                .expect("UTF-16 slice must decode cleanly");
        assert_eq!(extracted, "\"bad\"");
    }

    #[test]
    fn handles_empty_source_and_appends_line_when_missing_from_error_display() {
        let diagnostic = build_nom_diagnostic(
            "",
            &CoreError::NomMissingField { field: "kind" },
            SourceSpan::new(0, 0),
        );
        assert_eq!(diagnostic.start_line, 1);
        assert_eq!(diagnostic.start_column, 1);
        assert_eq!(diagnostic.end_line, 1);
        assert_eq!(diagnostic.end_column, 1);
        assert_eq!(diagnostic.start_offset, 0);
        assert_eq!(diagnostic.end_offset, 0);
        assert!(diagnostic.message.contains("(line 1)"));
    }
}
