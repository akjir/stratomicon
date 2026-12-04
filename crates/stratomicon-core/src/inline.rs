// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Single-pass inline syntax parser, interlink extractor, and identifier validator.

use stratomicon_library::{
    is_valid_identifier as library_is_valid_identifier,
    MAX_IDENTIFIER_BYTES as LIBRARY_MAX_ID_BYTES,
};

/// Maximum permitted byte length for a document or block identifier.
pub const MAX_IDENTIFIER_BYTES: usize = LIBRARY_MAX_ID_BYTES;

/// Maximum permitted inline spans produced from a single field string.
pub const MAX_INLINE_SPANS: usize = 512;

/// Parsed internal interlink targeting a stable document ID and optional block ID.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct InlineLink {
    /// Optional target block identifier inside the target document.
    pub block_id: Option<String>,
    /// Optional explicit display label supplied after `|`.
    pub label: Option<String>,
    /// Stable target document identifier.
    pub target_id: String,
}

/// Typed span produced by the single-pass inline parser.
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum InlineSpan {
    /// Bold formatted span (`**text**`).
    Bold(String),
    /// Inline literal code span (`` `text` ``).
    Code(String),
    /// Italic formatted span (`*text*`).
    Italic(String),
    /// Path-independent interlink (`[[target_id#block_id|label]]`).
    Link(InlineLink),
    /// Unformatted plain text run.
    Text(String),
}

/// Memoized search cursor guaranteeing amortized `O(1)` delimiter lookups per byte.
#[derive(Clone, Copy, Debug)]
struct DelimiterCache {
    exhausted: bool,
    next_position: Option<usize>,
}

impl DelimiterCache {
    /// Creates an empty unsearched delimiter cache.
    const fn new() -> Self {
        Self {
            exhausted: false,
            next_position: None,
        }
    }

    /// Returns the first byte offset at or after `from` where `needle` occurs, caching forward scans.
    fn find_at_or_after(&mut self, input: &str, needle: &str, from: usize) -> Option<usize> {
        if self.exhausted {
            return None;
        }
        if let Some(cached) = self.next_position {
            if cached >= from {
                return Some(cached);
            }
        }
        let remainder = input.get(from..)?;
        if let Some(relative) = remainder.find(needle) {
            let absolute = from + relative;
            self.next_position = Some(absolute);
            Some(absolute)
        } else {
            self.exhausted = true;
            self.next_position = None;
            None
        }
    }
}

/// Internal single-pass inline scanner state.
struct InlineScanner<'a> {
    bold_cache: DelimiterCache,
    code_cache: DelimiterCache,
    input: &'a str,
    italic_cache: DelimiterCache,
    link_close_cache: DelimiterCache,
    link_open_cache: DelimiterCache,
    offset: usize,
    spans: Vec<InlineSpan>,
    text_buffer: String,
}

impl<'a> InlineScanner<'a> {
    /// Initializes a scanner over `input`.
    fn new(input: &'a str) -> Self {
        Self {
            bold_cache: DelimiterCache::new(),
            code_cache: DelimiterCache::new(),
            input,
            italic_cache: DelimiterCache::new(),
            link_close_cache: DelimiterCache::new(),
            link_open_cache: DelimiterCache::new(),
            offset: 0,
            spans: Vec::new(),
            text_buffer: String::new(),
        }
    }

    /// Advances past the next UTF-8 scalar value and appends it to the pending text buffer.
    fn advance_plain_char(&mut self) {
        if let Some(character) = self
            .input
            .get(self.offset..)
            .and_then(|slice| slice.chars().next())
        {
            self.text_buffer.push(character);
            self.offset += character.len_utf8();
        } else {
            self.offset = self.input.len();
        }
    }

    /// Consumes the remainder of the input as a single plain-text span once span limits are reached.
    fn finish_remaining_as_text(&mut self) {
        if let Some(tail) = self.input.get(self.offset..) {
            self.text_buffer.push_str(tail);
        }
        self.offset = self.input.len();
        self.flush_text();
    }

    /// Flushes accumulated plain text into `spans` if non-empty.
    fn flush_text(&mut self) {
        if !self.text_buffer.is_empty() {
            let chunk = std::mem::take(&mut self.text_buffer);
            self.spans.push(InlineSpan::Text(chunk));
        }
    }

    /// Pushes a structured non-text span, flushing any pending plain text first.
    fn push_structured_span(&mut self, span: InlineSpan) {
        self.flush_text();
        self.spans.push(span);
    }

    /// Runs the scanner to completion and returns the bounded span list.
    fn scan(mut self) -> Vec<InlineSpan> {
        while self.offset < self.input.len() {
            let projected_count = self.spans.len() + usize::from(!self.text_buffer.is_empty());
            if projected_count + 1 >= MAX_INLINE_SPANS {
                self.finish_remaining_as_text();
                break;
            }
            self.step();
        }
        self.flush_text();
        self.spans
    }

    /// Inspects the current byte offset and consumes one formatted span or one plain character.
    fn step(&mut self) {
        let remaining = &self.input[self.offset..];
        if remaining.starts_with("[[") && self.try_parse_link() {
            return;
        }
        if remaining.starts_with('`') && self.try_parse_code() {
            return;
        }
        if remaining.starts_with("**") && self.try_parse_bold() {
            return;
        }
        if remaining.starts_with('*') && !remaining.starts_with("**") && self.try_parse_italic() {
            return;
        }
        self.advance_plain_char();
    }

    /// Attempts to consume a non-empty `**bold**` span at the current offset.
    fn try_parse_bold(&mut self) -> bool {
        let content_start = self.offset + 2;
        let Some(close_position) =
            self.bold_cache
                .find_at_or_after(self.input, "**", content_start)
        else {
            return false;
        };
        if close_position == content_start {
            self.text_buffer.push_str("**");
            self.offset = content_start;
            return true;
        }
        let content = &self.input[content_start..close_position];
        self.push_structured_span(InlineSpan::Bold(content.to_owned()));
        self.offset = close_position + 2;
        true
    }

    /// Attempts to consume a non-empty `` `code` `` span at the current offset.
    fn try_parse_code(&mut self) -> bool {
        let content_start = self.offset + 1;
        let Some(close_position) = self
            .code_cache
            .find_at_or_after(self.input, "`", content_start)
        else {
            return false;
        };
        if close_position == content_start {
            self.text_buffer.push('`');
            self.offset = content_start;
            return true;
        }
        let content = &self.input[content_start..close_position];
        self.push_structured_span(InlineSpan::Code(content.to_owned()));
        self.offset = close_position + 1;
        true
    }

    /// Attempts to consume a non-empty `*italic*` span at the current offset.
    fn try_parse_italic(&mut self) -> bool {
        let content_start = self.offset + 1;
        let Some(close_position) =
            self.italic_cache
                .find_at_or_after(self.input, "*", content_start)
        else {
            return false;
        };
        if close_position == content_start {
            return false;
        }
        let content = &self.input[content_start..close_position];
        self.push_structured_span(InlineSpan::Italic(content.to_owned()));
        self.offset = close_position + 1;
        true
    }

    /// Attempts to consume a validated `[[target_id#block_id|label]]` interlink.
    fn try_parse_link(&mut self) -> bool {
        let content_start = self.offset + 2;
        let Some(close_position) =
            self.link_close_cache
                .find_at_or_after(self.input, "]]", content_start)
        else {
            return false;
        };

        if let Some(nested_open) =
            self.link_open_cache
                .find_at_or_after(self.input, "[[", content_start)
        {
            if nested_open < close_position {
                return false;
            }
        }

        let inner = &self.input[content_start..close_position];
        let Some(parsed_link) = parse_link_inner(inner) else {
            return false;
        };

        self.push_structured_span(InlineSpan::Link(parsed_link));
        self.offset = close_position + 2;
        true
    }
}

/// Extracts every valid interlink referenced in an inline string.
#[must_use]
pub fn extract_links(input: &str) -> Vec<InlineLink> {
    let mut links = Vec::new();
    for span in parse_inline(input) {
        if let InlineSpan::Link(link) = span {
            links.push(link);
        }
    }
    links
}

/// Returns true when `candidate` is a valid lowercase ASCII identifier (`1..=64` bytes).
#[must_use]
pub fn is_valid_identifier(candidate: &str) -> bool {
    library_is_valid_identifier(candidate)
}

/// Parses an inline string into bounded [`InlineSpan`] values in a single `O(N)` pass.
#[must_use]
pub fn parse_inline(input: &str) -> Vec<InlineSpan> {
    if input.is_empty() {
        return Vec::new();
    }
    InlineScanner::new(input).scan()
}

/// Strips inline delimiters and projects interlinks to readable plain text for indexing.
#[must_use]
pub fn to_plain_text(input: &str) -> String {
    let mut output = String::with_capacity(input.len());
    for span in parse_inline(input) {
        append_span_plain_text(&mut output, &span);
    }
    output
}

/// Appends the plain-text representation of one [`InlineSpan`] into `output`.
fn append_span_plain_text(output: &mut String, span: &InlineSpan) {
    match span {
        InlineSpan::Bold(text)
        | InlineSpan::Code(text)
        | InlineSpan::Italic(text)
        | InlineSpan::Text(text) => output.push_str(text),
        InlineSpan::Link(link) => {
            if let Some(label) = &link.label {
                output.push_str(label);
            } else {
                output.push_str(&link.target_id);
            }
        }
    }
}

/// Parses the interior of `[[...]]` into a validated [`InlineLink`].
fn parse_link_inner(inner: &str) -> Option<InlineLink> {
    if inner.is_empty() || inner.contains('\n') || inner.contains('\r') {
        return None;
    }

    let (target_part, label) = match inner.split_once('|') {
        Some((target_slice, label_slice)) => {
            let trimmed_label = label_slice.trim();
            if trimmed_label.is_empty() {
                return None;
            }
            (target_slice, Some(trimmed_label.to_owned()))
        }
        None => (inner, None),
    };

    let (target_id, block_id) =
        if let Some((document_slice, block_slice)) = target_part.split_once('#') {
            if !is_valid_identifier(document_slice) || !is_valid_identifier(block_slice) {
                return None;
            }
            (document_slice.to_owned(), Some(block_slice.to_owned()))
        } else {
            if !is_valid_identifier(target_part) {
                return None;
            }
            (target_part.to_owned(), None)
        };

    Some(InlineLink {
        block_id,
        label,
        target_id,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn identifier_validation_enforces_charset_and_exact_bounds() {
        assert!(is_valid_identifier("a"));
        assert!(is_valid_identifier("doc-welcome_01"));
        assert!(is_valid_identifier(&"a".repeat(MAX_IDENTIFIER_BYTES - 1)));
        assert!(is_valid_identifier(&"a".repeat(MAX_IDENTIFIER_BYTES)));

        let invalid = [
            "",
            "-starts-with-hyphen",
            "_starts-with-underscore",
            "UpperCase",
            "has space",
            "has/slash",
            "has.dot",
            "has#hash",
            "has|pipe",
            &"a".repeat(MAX_IDENTIFIER_BYTES + 1),
        ];
        for candidate in invalid {
            assert!(
                !is_valid_identifier(candidate),
                "expected invalid identifier for `{candidate}`"
            );
        }
    }

    #[test]
    fn parse_inline_handles_minimal_formatting_and_all_link_forms() {
        let input = "See **bold**, *italic*, `code`, [[doc-a]], [[doc-b#blk-1]], [[doc-c|Custom]], and [[doc-d#blk-2|Deep label]].";
        let spans = parse_inline(input);

        assert_eq!(
            spans,
            vec![
                InlineSpan::Text("See ".into()),
                InlineSpan::Bold("bold".into()),
                InlineSpan::Text(", ".into()),
                InlineSpan::Italic("italic".into()),
                InlineSpan::Text(", ".into()),
                InlineSpan::Code("code".into()),
                InlineSpan::Text(", ".into()),
                InlineSpan::Link(InlineLink {
                    block_id: None,
                    label: None,
                    target_id: "doc-a".into(),
                }),
                InlineSpan::Text(", ".into()),
                InlineSpan::Link(InlineLink {
                    block_id: Some("blk-1".into()),
                    label: None,
                    target_id: "doc-b".into(),
                }),
                InlineSpan::Text(", ".into()),
                InlineSpan::Link(InlineLink {
                    block_id: None,
                    label: Some("Custom".into()),
                    target_id: "doc-c".into(),
                }),
                InlineSpan::Text(", and ".into()),
                InlineSpan::Link(InlineLink {
                    block_id: Some("blk-2".into()),
                    label: Some("Deep label".into()),
                    target_id: "doc-d".into(),
                }),
                InlineSpan::Text(".".into()),
            ]
        );

        let links = extract_links(input);
        assert_eq!(links.len(), 4);
        assert_eq!(
            to_plain_text(input),
            "See bold, italic, code, doc-a, doc-b, Custom, and Deep label."
        );
    }

    #[test]
    fn parse_inline_treats_malformed_delimiters_and_invalid_links_as_plain_text() {
        let cases = [
            "unclosed **bold and *italic and `code",
            "broken [[]] and [[UPPER]] and [[doc-1#BAD]] and [[doc-1|]] and [[doc-1#]]",
            "nested [[outer [[doc-valid]]]]",
            "empty **** and ** and ``",
        ];

        for input in cases {
            let spans = parse_inline(input);
            assert!(!spans.is_empty(), "non-empty input must yield spans");
        }

        let links = extract_links("broken [[]] [[BAD]] [[doc-ok]] [[doc-2#bad!]]");
        assert_eq!(
            links,
            vec![InlineLink {
                block_id: None,
                label: None,
                target_id: "doc-ok".into(),
            }]
        );
    }

    #[test]
    fn parse_inline_enforces_span_bound_and_linear_time_on_adversarial_delimiters() {
        let many_links = "[[doc-a]] ".repeat(MAX_INLINE_SPANS + 20);
        let spans = parse_inline(&many_links);
        assert!(
            spans.len() <= MAX_INLINE_SPANS,
            "span count {} exceeded MAX_INLINE_SPANS",
            spans.len()
        );

        let adversarial = format!(
            "{}{}{}",
            "*".repeat(20_000),
            "`".repeat(20_000),
            "[[".repeat(20_000)
        );
        let adversarial_spans = parse_inline(&adversarial);
        assert_eq!(adversarial_spans, vec![InlineSpan::Text(adversarial)]);
    }
}
