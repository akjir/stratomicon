// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Structured `.nom` Layer 1 syntax diagnostics with exact UTF-16 source coordinates.

use stratomicon_library::NomBaseError;

use crate::error::CoreError;

/// Structured `.nom` syntax or duplicate-ID error with source coordinates for editor highlighting.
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
}

/// One-based line/column and UTF-16 code-unit offsets mapped from a UTF-8 [`SourceSpan`].
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) struct Utf16SpanCoordinates {
    /// One-based exclusive end column in UTF-16 code units.
    pub end_column: usize,
    /// One-based end line number.
    pub end_line: usize,
    /// Exclusive end offset in UTF-16 code units within the raw `.nom` source.
    pub end_offset: usize,
    /// One-based inclusive start column in UTF-16 code units.
    pub start_column: usize,
    /// One-based start line number.
    pub start_line: usize,
    /// Inclusive start offset in UTF-16 code units within the raw `.nom` source.
    pub start_offset: usize,
}

/// Single UTF-16 source location tracked during line/column scanning.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
struct Utf16Point {
    column: usize,
    line: usize,
    offset: usize,
}

/// Builds a [`NomDiagnostic`] from a Layer 1 [`NomBaseError`] with exact UTF-16 highlight coordinates.
#[must_use]
pub(crate) fn build_nom_base_diagnostic(source: &str, error: &NomBaseError) -> NomDiagnostic {
    let span = span_for_line_and_utf8_column(source, error.line, error.column);
    build_nom_diagnostic(source, &CoreError::NomBase(*error), span)
}

/// Builds a [`NomDiagnostic`] by mapping a UTF-8 byte [`SourceSpan`] to line, column, and UTF-16 offsets.
#[must_use]
pub(crate) fn build_nom_diagnostic(
    source: &str,
    error: &CoreError,
    span: SourceSpan,
) -> NomDiagnostic {
    let coordinates = map_span_to_utf16_coordinates(source, span);
    let base_message = error.to_string();
    let message = if base_message.contains("(line ") {
        base_message
    } else {
        format!("{base_message} (line {})", coordinates.start_line)
    };

    NomDiagnostic {
        code: error.code().to_owned(),
        end_column: coordinates.end_column,
        end_line: coordinates.end_line,
        end_offset: coordinates.end_offset,
        message,
        start_column: coordinates.start_column,
        start_line: coordinates.start_line,
        start_offset: coordinates.start_offset,
    }
}

/// Locates the UTF-8 byte span of `<entity_id>` inside a Layer-1-valid `NOM 1.0.0` source string.
#[must_use]
pub(crate) fn find_entity_id_span(source: &str, entity_line: usize, entity_id: &str) -> SourceSpan {
    let line_start = byte_offset_of_line(source, entity_line);
    let line_end = source[line_start..]
        .find('\n')
        .map_or(source.len(), |offset| line_start + offset);
    let trimmed_line_end =
        if line_end > line_start && source.as_bytes().get(line_end - 1) == Some(&b'\r') {
            line_end - 1
        } else {
            line_end
        };
    let line_slice = &source[line_start..trimmed_line_end];
    let bytes = line_slice.as_bytes();
    let mut index: usize = 0;

    // Skip optional leading horizontal whitespace (`SPACE` / `TAB`).
    while matches!(bytes.get(index), Some(b' ' | b'\t')) {
        index += 1;
    }
    // Skip `<entity_directive>` token.
    let directive_start = index;
    while matches!(bytes.get(index), Some(&byte) if !matches!(byte, b' ' | b'\t')) {
        index += 1;
    }
    if index == directive_start {
        return SourceSpan::new(line_start, trimmed_line_end);
    }
    // Skip mandatory horizontal whitespace between `<entity_directive>` and `<entity_id>`.
    let separator_start = index;
    while matches!(bytes.get(index), Some(b' ' | b'\t')) {
        index += 1;
    }
    if index > separator_start && !entity_id.is_empty() {
        if let Some(after_id) = line_slice
            .get(index..)
            .and_then(|remainder| remainder.strip_prefix(entity_id))
        {
            if matches!(after_id.as_bytes().first(), Some(b' ' | b'\t')) {
                let start = line_start + index;
                return SourceSpan::new(start, start + entity_id.len());
            }
        }
    }
    SourceSpan::new(line_start, trimmed_line_end)
}

/// Returns the starting UTF-8 byte offset of 1-based `target_line` within `source`.
fn byte_offset_of_line(source: &str, target_line: usize) -> usize {
    if target_line <= 1 {
        return 0;
    }
    let mut current_line: usize = 1;
    for (index, byte) in source.bytes().enumerate() {
        if byte == b'\n' {
            current_line += 1;
            if current_line == target_line {
                return index + 1;
            }
        }
    }
    source.len()
}

/// Maps a UTF-8 byte span in `source` to one-based `(line, column)` and UTF-16 offsets in one pass.
fn map_span_to_utf16_coordinates(source: &str, span: SourceSpan) -> Utf16SpanCoordinates {
    let bytes = source.as_bytes();
    let start_byte = span.start.min(source.len());
    let end_byte = span.end.clamp(start_byte, source.len());

    let mut cursor = Utf16Point {
        column: 1,
        line: 1,
        offset: 0,
    };
    let mut start_position: Option<Utf16Point> = None;
    let mut end_position: Option<Utf16Point> = None;

    for (byte_index, character) in source.char_indices() {
        if start_position.is_none() && byte_index >= start_byte {
            start_position = Some(cursor);
        }
        if end_position.is_none() && byte_index >= end_byte {
            end_position = Some(cursor);
        }
        if start_position.is_some() && end_position.is_some() {
            break;
        }

        let utf16_width = character.len_utf16();
        cursor.offset = cursor.offset.saturating_add(utf16_width);
        if character == '\n' {
            cursor.line = cursor.line.saturating_add(1);
            cursor.column = 1;
        } else if character == '\r' && bytes.get(byte_index + 1) == Some(&b'\n') {
            // CRLF line terminator advances UTF-16 offset without incrementing visible line column.
        } else {
            cursor.column = cursor.column.saturating_add(utf16_width);
        }
    }

    let start = start_position.unwrap_or(cursor);
    let end = end_position.unwrap_or(cursor);
    Utf16SpanCoordinates {
        end_column: end.column,
        end_line: end.line,
        end_offset: end.offset,
        start_column: start.column,
        start_line: start.line,
        start_offset: start.offset,
    }
}

/// Maps a 1-based `(line, utf8_column)` coordinate to a non-empty highlight [`SourceSpan`] when possible.
fn span_for_line_and_utf8_column(source: &str, line: usize, column: usize) -> SourceSpan {
    let line_start = byte_offset_of_line(source, line);
    let line_end = source[line_start..]
        .find('\n')
        .map_or(source.len(), |offset| line_start + offset);
    let trimmed_line_end =
        if line_end > line_start && source.as_bytes().get(line_end - 1) == Some(&b'\r') {
            line_end - 1
        } else {
            line_end
        };

    let desired = line_start.saturating_add(column.saturating_sub(1));
    let mut start = desired.min(trimmed_line_end);
    while start > line_start && !source.is_char_boundary(start) {
        start -= 1;
    }
    if start >= trimmed_line_end {
        return SourceSpan::new(start, start);
    }

    let tail = &source[start..trimmed_line_end];
    let token_len = match tail
        .find(|character: char| character.is_whitespace() || matches!(character, '{' | '}'))
    {
        Some(0) => tail.chars().next().map_or(0, char::len_utf8),
        Some(len) => len,
        None => tail.len(),
    };
    SourceSpan::new(start, start + token_len)
}

#[cfg(test)]
mod tests {
    use stratomicon_library::NomBaseErrorCode;

    use super::*;

    #[test]
    fn maps_nom_base_error_and_unicode_spans_to_exact_utf16_coordinates() {
        let source = "NOM 1.0.0\n\nrecord 4wElC0mE1a 2026-12-06T12:00:00Z {\n    label \"äöü\"\n    bad\n}\n";
        let error = NomBaseError::new(NomBaseErrorCode::MissingDirectiveArgument, 5, 5);
        let diagnostic = build_nom_base_diagnostic(source, &error);

        assert_eq!(diagnostic.code, "nom_missing_directive_argument");
        assert_eq!(diagnostic.start_line, 5);
        assert_eq!(diagnostic.start_column, 5);
        assert_eq!(diagnostic.end_line, 5);
        assert_eq!(diagnostic.end_column, 8);
        assert!(diagnostic.message.contains("(line 5"));

        let utf16_units: Vec<u16> = source.encode_utf16().collect();
        let extracted =
            String::from_utf16(&utf16_units[diagnostic.start_offset..diagnostic.end_offset])
                .expect("UTF-16 slice must decode cleanly");
        assert_eq!(extracted, "bad");
    }

    #[test]
    fn finds_entity_id_span_and_handles_empty_source() {
        let source = "NOM 1.0.0\n\nrecord 4wElC0mE1a 2026-12-06T12:00:00Z {\n}\n";
        let span = find_entity_id_span(source, 3, "4wElC0mE1a");
        assert_eq!(&source[span.start..span.end], "4wElC0mE1a");

        let empty_diagnostic =
            build_nom_diagnostic("", &CoreError::DuplicateEntityId, SourceSpan::new(0, 0));
        assert_eq!(empty_diagnostic.start_line, 1);
        assert_eq!(empty_diagnostic.start_column, 1);
        assert!(empty_diagnostic.message.contains("(line 1)"));
    }

    #[test]
    fn find_entity_id_span_targets_entity_id_token_when_directive_contains_id() {
        let embedded = "NOM 1.0.0\n\nmy_4wElC0mE1a_doc 4wElC0mE1a 2026-12-06T12:00:00Z {\n}\n";
        let embedded_span = find_entity_id_span(embedded, 3, "4wElC0mE1a");
        assert_eq!(
            embedded_span,
            SourceSpan::new(29, 39),
            "must highlight <entity_id> rather than substring inside <entity_directive>"
        );
        assert_eq!(
            &embedded[embedded_span.start..embedded_span.end],
            "4wElC0mE1a"
        );

        let diagnostic =
            build_nom_diagnostic(embedded, &CoreError::DuplicateEntityId, embedded_span);
        assert_eq!(diagnostic.start_line, 3);
        assert_eq!(diagnostic.start_column, 19);
        assert_eq!(diagnostic.end_column, 29);

        let identical = "NOM 1.0.0\n\ncollection collection 2026-12-06T12:00:00Z {\n}\n";
        let identical_span = find_entity_id_span(identical, 3, "collection");
        assert_eq!(
            identical_span,
            SourceSpan::new(22, 32),
            "must highlight second token when <entity_directive> equals <entity_id>"
        );

        let tabbed_crlf =
            "NOM 1.0.0\r\n\r\n  \tcollection\t\tcollection\t2026-12-06T12:00:00Z {\r\n}\r\n";
        let tabbed_span = find_entity_id_span(tabbed_crlf, 3, "collection");
        assert_eq!(
            &tabbed_crlf[tabbed_span.start..tabbed_span.end],
            "collection"
        );
        let tabbed_diagnostic =
            build_nom_diagnostic(tabbed_crlf, &CoreError::DuplicateEntityId, tabbed_span);
        assert_eq!(tabbed_diagnostic.start_line, 3);
        assert_eq!(tabbed_diagnostic.start_column, 16);
        assert_eq!(tabbed_diagnostic.end_column, 26);
    }
}
