// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Single-pass inline syntax parser, `NOM-ADDR-001` interlink extractor, and identifier validator.

use stratomicon_library::{is_valid_identifier as library_is_valid_identifier, parse_node_address};

/// Maximum permitted inline spans produced from a single field string.
pub const MAX_INLINE_SPANS: usize = 512;

/// Parsed canonical `NOM-ADDR-001` interlink targeting a 10-char Base62 Entity ID and optional block path.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct InlineLink {
    /// Optional explicit display label supplied after `|`.
    pub label: Option<String>,
    /// Optional colon-joined `<block_id>[:<sub_block_id>...]` path inside the target entity.
    pub target_block_path: Option<String>,
    /// Immutable 10-character Base62 `<entity_id>` (`NOM-ID-001`).
    pub target_entity_id: String,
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
    /// Path-independent canonical interlink (`[[<entity_id>[:<block_id>]*[|<label>]]]`).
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

    /// Attempts to consume a validated `[[<entity_id>[:<block_id>]*[|<label>]]]` interlink.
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

/// Extracts every valid `NOM-ADDR-001` interlink referenced in an inline string.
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
                output.push_str(&link.target_entity_id);
            }
        }
    }
}

/// Parses the interior of `[[...]]` into a validated `NOM-ADDR-001` [`InlineLink`].
fn parse_link_inner(inner: &str) -> Option<InlineLink> {
    if inner.is_empty() || inner.contains('\n') || inner.contains('\r') {
        return None;
    }

    let (address_part, label) = match inner.split_once('|') {
        Some((target_slice, label_slice)) => {
            let trimmed_label = label_slice.trim();
            if trimmed_label.is_empty() {
                return None;
            }
            (target_slice, Some(trimmed_label.to_owned()))
        }
        None => (inner, None),
    };

    let segments = parse_node_address(address_part).ok()?;
    let target_entity_id = (*segments.first()?).to_owned();
    let target_block_path = if segments.len() > 1 {
        Some(segments[1..].join(":"))
    } else {
        None
    };

    Some(InlineLink {
        label,
        target_block_path,
        target_entity_id,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_inline_handles_minimal_formatting_and_canonical_nom_addr_001_links() {
        let input = "See **bold**, *italic*, `code`, [[4wElC0mE1a]], [[5cOrEdEs1g:b1pR0p]], [[6tSkMv01aB|Custom]], and [[7tPlN0tE1a:blk1:sub2|Deep label]].";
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
                    label: None,
                    target_block_path: None,
                    target_entity_id: "4wElC0mE1a".into(),
                }),
                InlineSpan::Text(", ".into()),
                InlineSpan::Link(InlineLink {
                    label: None,
                    target_block_path: Some("b1pR0p".into()),
                    target_entity_id: "5cOrEdEs1g".into(),
                }),
                InlineSpan::Text(", ".into()),
                InlineSpan::Link(InlineLink {
                    label: Some("Custom".into()),
                    target_block_path: None,
                    target_entity_id: "6tSkMv01aB".into(),
                }),
                InlineSpan::Text(", and ".into()),
                InlineSpan::Link(InlineLink {
                    label: Some("Deep label".into()),
                    target_block_path: Some("blk1:sub2".into()),
                    target_entity_id: "7tPlN0tE1a".into(),
                }),
                InlineSpan::Text(".".into()),
            ]
        );

        let links = extract_links(input);
        assert_eq!(links.len(), 4);
        assert_eq!(
            to_plain_text(input),
            "See bold, italic, code, 4wElC0mE1a, 5cOrEdEs1g, Custom, and Deep label."
        );
    }

    #[test]
    fn parse_inline_rejects_legacy_hash_links_and_non_base62_entity_ids() {
        let cases = [
            "unclosed **bold and *italic and `code",
            "legacy [[doc-welcome]] and [[doc-welcome#blk-1]] and [[4wElC0mE1a#b1pR0p]]",
            "broken [[]] and [[short]] and [[4wElC0mE1a|]] and [[4wElC0mE1a:]]",
            "nested [[outer [[4wElC0mE1a]]]]",
            "empty **** and ** and ``",
        ];

        for input in cases {
            let spans = parse_inline(input);
            assert!(!spans.is_empty(), "non-empty input must yield spans");
        }

        let links = extract_links(
            "legacy [[doc-ok]] [[4wElC0mE1a#blk]] [[4wElC0mE1a:b1]] [[5cOrEdEs1g:bad!]]",
        );
        assert_eq!(
            links,
            vec![InlineLink {
                label: None,
                target_block_path: Some("b1".into()),
                target_entity_id: "4wElC0mE1a".into(),
            }]
        );
    }

    #[test]
    fn parse_inline_enforces_span_bound_and_linear_time_on_adversarial_delimiters() {
        let many_links = "[[4wElC0mE1a]] ".repeat(MAX_INLINE_SPANS + 20);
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
