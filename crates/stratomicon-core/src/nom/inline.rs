// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Single-pass inline syntax parser and `NOM-ADDR-001` interlink extractor.

use stratomicon_library::parse_node_address;

/// Maximum permitted inline spans produced from a single field string.
pub const MAX_INLINE_SPANS: usize = 512;

/// Initial bounded capacity for plain-text staging inside [`InlineScanner`].
const INITIAL_TEXT_BUFFER_CAPACITY: usize = 64;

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
            text_buffer: String::with_capacity(input.len().min(INITIAL_TEXT_BUFFER_CAPACITY)),
        }
    }

    /// Advances past the current byte and any following non-delimiter bytes in one slice push.
    fn advance_plain_run(&mut self) {
        let search_start = self.offset + 1;
        let run_end = self
            .input
            .as_bytes()
            .get(search_start..)
            .and_then(|tail| {
                tail.iter()
                    .position(|byte| matches!(byte, b'[' | b'`' | b'*'))
            })
            .map_or(self.input.len(), |relative| search_start + relative);
        if let Some(slice) = self.input.get(self.offset..run_end) {
            self.text_buffer.push_str(slice);
        }
        self.offset = run_end;
    }

    /// Consumes a non-empty `**bold**` span at the current offset, or consumes `**` as literal
    /// plain text when unclosed or empty (`****`) so the second `*` cannot open an italic span.
    fn consume_bold(&mut self) {
        let content_start = self.offset + 2;
        let Some(close_position) =
            self.bold_cache
                .find_at_or_after(self.input, "**", content_start)
        else {
            self.text_buffer.push_str("**");
            self.offset = content_start;
            return;
        };
        if close_position == content_start {
            self.text_buffer.push_str("**");
            self.offset = content_start;
            return;
        }
        let content = &self.input[content_start..close_position];
        self.push_structured_span(InlineSpan::Bold(content.to_owned()));
        self.offset = close_position + 2;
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

    /// Inspects the current byte offset and consumes one formatted span or one plain-text run.
    fn step(&mut self) {
        let remaining = &self.input[self.offset..];
        if remaining.starts_with("[[") && self.try_parse_link() {
            return;
        }
        if remaining.starts_with('`') && self.try_parse_code() {
            return;
        }
        if remaining.starts_with("**") {
            self.consume_bold();
            return;
        }
        if remaining.starts_with('*') && self.try_parse_italic() {
            return;
        }
        self.advance_plain_run();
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

/// Parses an inline string into bounded [`InlineSpan`] values in a single `O(N)` pass.
#[must_use]
pub fn parse_inline(input: &str) -> Vec<InlineSpan> {
    if input.is_empty() {
        return Vec::new();
    }
    if !has_inline_syntax_byte(input) {
        return vec![InlineSpan::Text(input.to_owned())];
    }
    InlineScanner::new(input).scan()
}

/// Projects readable plain text and extracts all valid `NOM-ADDR-001` interlinks in one pass.
#[must_use]
pub(crate) fn extract_plain_text_and_links(input: &str) -> (String, Vec<InlineLink>) {
    if !has_inline_syntax_byte(input) {
        return (input.to_owned(), Vec::new());
    }
    let mut output = String::with_capacity(input.len());
    let mut links = Vec::new();
    for span in parse_inline(input) {
        append_span_plain_text_and_link(&mut output, &mut links, span);
    }
    (output, links)
}

/// Appends the plain-text projection of `span` into `output` and collects link spans into `links`.
fn append_span_plain_text_and_link(
    output: &mut String,
    links: &mut Vec<InlineLink>,
    span: InlineSpan,
) {
    match span {
        InlineSpan::Bold(text)
        | InlineSpan::Code(text)
        | InlineSpan::Italic(text)
        | InlineSpan::Text(text) => output.push_str(&text),
        InlineSpan::Link(link) => {
            if let Some(label) = &link.label {
                output.push_str(label);
            } else {
                output.push_str(&link.target_entity_id);
            }
            links.push(link);
        }
    }
}

/// Returns true when `input` contains any inline formatting or link delimiter byte.
fn has_inline_syntax_byte(input: &str) -> bool {
    input
        .as_bytes()
        .iter()
        .any(|byte| matches!(byte, b'[' | b'`' | b'*'))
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

    fn reference_plain_text_from_spans(spans: &[InlineSpan]) -> String {
        let mut output = String::new();
        for span in spans {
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
        output
    }

    fn reference_links_from_spans(spans: &[InlineSpan]) -> Vec<InlineLink> {
        let mut links = Vec::new();
        for span in spans {
            if let InlineSpan::Link(link) = span {
                links.push(link.clone());
            }
        }
        links
    }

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

        let (plain_text, links) = extract_plain_text_and_links(input);
        assert_eq!(links.len(), 4);
        assert_eq!(
            plain_text,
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

        let (_, links) = extract_plain_text_and_links(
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

    #[test]
    fn extract_plain_text_and_links_matches_individual_projections_across_edge_cases() {
        let many_links = "[[4wElC0mE1a]] ".repeat(MAX_INLINE_SPANS + 20);
        let adversarial = format!(
            "{}{}{}",
            "*".repeat(2_000),
            "`".repeat(2_000),
            "[[".repeat(2_000)
        );
        let cases = [
            "",
            "Plain ASCII without any inline syntax delimiters.",
            "Plain UTF-8 without syntax: äöü ß 日本語 🚀 café.",
            "See **bold**, *italic*, `code`, [[4wElC0mE1a]], [[5cOrEdEs1g:b1pR0p|Übersicht 🚀]].",
            "UTF-8 adjacent to delimiters: ä**ö**ü*ß*`漢`[[4wElC0mE1a|日本語]]🚀",
            "Code suppresses links: `[[4wElC0mE1a]]` and **[[4wElC0mE1a]]** vs [[5cOrEdEs1g]].",
            "Unclosed **bold and *italic and `code and [single] bracket",
            "Empty delimiters **** and *** and ** and `` and [[]]",
            "Nested [[outer [[4wElC0mE1a]]]] and trailing [[5cOrEdEs1g:b1|Label]]",
            many_links.as_str(),
            adversarial.as_str(),
        ];

        for input in cases {
            let spans = parse_inline(input);
            let expected_plain = reference_plain_text_from_spans(&spans);
            let expected_links = reference_links_from_spans(&spans);

            let (combined_plain, combined_links) = extract_plain_text_and_links(input);
            assert_eq!(
                combined_plain, expected_plain,
                "combined plain text diverged for input `{input}`"
            );
            assert_eq!(
                combined_links, expected_links,
                "combined links diverged for input `{input}`"
            );
        }
    }

    #[test]
    fn unclosed_bold_stays_literal_and_does_not_swallow_following_links_as_italic() {
        let input = "**Note: see [[4wElC0mE1a]] *urgent*";
        let spans = parse_inline(input);
        assert_eq!(
            spans,
            vec![
                InlineSpan::Text("**Note: see ".into()),
                InlineSpan::Link(InlineLink {
                    label: None,
                    target_block_path: None,
                    target_entity_id: "4wElC0mE1a".into(),
                }),
                InlineSpan::Text(" ".into()),
                InlineSpan::Italic("urgent".into()),
            ]
        );

        let (plain_text, links) = extract_plain_text_and_links(input);
        assert_eq!(plain_text, "**Note: see 4wElC0mE1a urgent");
        assert_eq!(
            links,
            vec![InlineLink {
                label: None,
                target_block_path: None,
                target_entity_id: "4wElC0mE1a".into(),
            }]
        );

        let unclosed = "unclosed **bold and *italic and `code";
        assert_eq!(
            parse_inline(unclosed),
            vec![InlineSpan::Text(unclosed.into())]
        );
        assert_eq!(parse_inline("***"), vec![InlineSpan::Text("***".into())]);
        assert_eq!(
            parse_inline("***italic*"),
            vec![
                InlineSpan::Text("**".into()),
                InlineSpan::Italic("italic".into()),
            ]
        );
    }
}
