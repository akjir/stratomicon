// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Single-pass inline syntax parser, external link detector, and `NOM-ADDR-001` interlink extractor.

use stratomicon_library::{
    is_valid_http_url, is_valid_inline_local_path, parse_node_address, MAX_HTTP_URL_BYTES,
    MAX_INLINE_LOCAL_PATH_BYTES,
};

/// Maximum permitted inline spans (outer plus nested child spans) produced from a single field string.
pub const MAX_INLINE_SPANS: usize = 512;

/// Initial bounded capacity for plain-text staging inside [`SpanVecSink`].
#[cfg(test)]
const INITIAL_TEXT_BUFFER_CAPACITY: usize = 64;

/// Maximum UTF-8 bytes scanned for an external URL or local path target.
const MAX_EXTERNAL_TARGET_BYTES: usize = MAX_HTTP_URL_BYTES;

const _: () = assert!(MAX_EXTERNAL_TARGET_BYTES == MAX_INLINE_LOCAL_PATH_BYTES);

/// Parsed external web URL or local path link inside an inline field string.
#[cfg(test)]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ExternalLink {
    /// Classification distinguishing web URLs (`http://`/`https://`) from local paths.
    pub kind: ExternalLinkKind,
    /// Optional explicit display label supplied in `[label](target)`.
    pub label: Option<String>,
    /// Validated external URL or local path string exactly as written.
    pub target: String,
}

/// Target category of a parsed external link.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum ExternalLinkKind {
    /// Local OS path (`file:///...`, `/...`, `~/...`, or `C:/...` / `C:\...`).
    LocalPath,
    /// External `http://` or `https://` web URL.
    Url,
}

/// Inline formatting container kind passed from [`InlineScanner`] to [`InlineSink`].
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum FormattedSpanKind {
    Bold,
    Highlight,
    Italic,
    Strikethrough,
}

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

/// Typed span produced by the single-pass inline parser (test reference AST).
#[cfg(test)]
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum InlineSpan {
    /// Bold formatted span (`**...**`) containing bounded non-formatting child spans.
    Bold(Vec<InlineSpan>),
    /// Inline literal code span (`` `text` ``) suppressing all formatting and link syntax.
    Code(String),
    /// Validated external web URL or local path (`[label](target)` or bare `http(s)://`/`file:///`).
    ExternalLink(ExternalLink),
    /// Highlighted span (`==...==`) containing bounded non-formatting child spans.
    Highlight(Vec<InlineSpan>),
    /// Italic formatted span (`*...*`) containing bounded non-formatting child spans.
    Italic(Vec<InlineSpan>),
    /// Path-independent canonical interlink (`[[<entity_id>[:<block_id>]*[|<label>]]]`).
    Link(InlineLink),
    /// Strikethrough formatted span (`~~...~~`) containing bounded non-formatting child spans.
    Strikethrough(Vec<InlineSpan>),
    /// Unformatted plain text run.
    Text(String),
}

/// Memoized cursor locating the next bare `http://`, `https://`, or `file:///` scheme start in `O(N)` total time.
#[derive(Clone, Copy, Debug)]
struct BareLinkCache {
    exhausted: bool,
    next_start: Option<usize>,
}

impl BareLinkCache {
    /// Creates an empty unsearched bare-link scheme cursor.
    const fn new() -> Self {
        Self {
            exhausted: false,
            next_start: None,
        }
    }

    /// Returns the first byte offset at or after `from` where `http://`, `https://`, or `file:///` begins.
    fn find_at_or_after(&mut self, input: &str, from: usize) -> Option<usize> {
        if self.exhausted {
            return None;
        }
        if let Some(cached) = self.next_start {
            if cached >= from {
                return Some(cached);
            }
        }
        let mut cursor = from;
        while let Some(remainder) = input.get(cursor..) {
            let Some(relative) = remainder.find("://") else {
                self.exhausted = true;
                self.next_start = None;
                return None;
            };
            let separator = cursor + relative;
            if let Some(start) = bare_scheme_start_before(input, separator) {
                if start >= from {
                    self.next_start = Some(start);
                    return Some(start);
                }
            }
            cursor = separator + 3;
        }
        self.exhausted = true;
        self.next_start = None;
        None
    }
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

/// Memoized cursor locating the next valid closing `==` delimiter (exact pair, non-whitespace predecessor) in `O(N)` total time.
#[derive(Clone, Copy, Debug)]
struct HighlightCloseCache {
    exhausted: bool,
    next_position: Option<usize>,
}

impl HighlightCloseCache {
    /// Creates an empty unsearched highlight-closer cursor.
    const fn new() -> Self {
        Self {
            exhausted: false,
            next_position: None,
        }
    }

    /// Returns the first byte offset at or after `from` where a valid closing `==` occurs.
    fn find_at_or_after(&mut self, input: &str, from: usize) -> Option<usize> {
        if self.exhausted {
            return None;
        }
        if let Some(cached) = self.next_position {
            if cached >= from {
                return Some(cached);
            }
        }
        let bytes = input.as_bytes();
        let mut cursor = from;
        while let Some(remainder) = input.get(cursor..) {
            let Some(relative) = remainder.find("==") else {
                self.exhausted = true;
                self.next_position = None;
                return None;
            };
            let position = cursor + relative;
            let preceded_by_eq = position > 0 && bytes[position - 1] == b'=';
            let followed_by_eq = bytes.get(position + 2) == Some(&b'=');
            if preceded_by_eq || followed_by_eq {
                cursor = position + 2;
                while bytes.get(cursor) == Some(&b'=') {
                    cursor += 1;
                }
                continue;
            }
            if is_non_whitespace_before(input, position) {
                self.next_position = Some(position);
                return Some(position);
            }
            cursor = position + 2;
        }
        self.exhausted = true;
        self.next_position = None;
        None
    }
}

/// Shared span counter enforcing [`MAX_INLINE_SPANS`] across outer spans and nested formatted children.
#[derive(Clone, Copy, Debug)]
struct SpanBudget {
    used: usize,
}

impl SpanBudget {
    /// Creates a fresh zero-used span budget.
    const fn new() -> Self {
        Self { used: 0 }
    }
}

/// Zero-cost output sink parameterized into [`InlineScanner`] so [`extract_plain_text_and_links_into`]
/// streams directly into caller buffers with identical [`MAX_INLINE_SPANS`] budget accounting and
/// zero intermediate AST nodes.
trait InlineSink {
    fn emit_code(&mut self, content: &str, budget: &mut SpanBudget);

    fn emit_external_link(
        &mut self,
        kind: ExternalLinkKind,
        label: Option<&str>,
        target: &str,
        budget: &mut SpanBudget,
    );

    fn emit_formatted_container(
        &mut self,
        content: &str,
        kind: FormattedSpanKind,
        budget: &mut SpanBudget,
        child_span_limit: usize,
    );

    fn emit_link(&mut self, link: InlineLink, budget: &mut SpanBudget);

    fn flush_text(&mut self, budget: &mut SpanBudget);

    fn has_pending_text(&self) -> bool;

    fn push_text_char(&mut self, character: char);

    fn push_text_slice(&mut self, slice: &str);
}

/// Streaming sink writing plain text and canonical interlinks directly into caller-owned buffers.
struct PlainAndLinksSink<'out> {
    has_pending_text: bool,
    links: &'out mut Vec<InlineLink>,
    output: &'out mut String,
}

impl InlineSink for PlainAndLinksSink<'_> {
    fn emit_code(&mut self, content: &str, budget: &mut SpanBudget) {
        self.flush_text(budget);
        self.output.push_str(content);
        budget.used += 1;
    }

    fn emit_external_link(
        &mut self,
        _kind: ExternalLinkKind,
        label: Option<&str>,
        target: &str,
        budget: &mut SpanBudget,
    ) {
        self.flush_text(budget);
        if let Some(label_text) = label {
            self.output.push_str(label_text);
        } else {
            self.output.push_str(target);
        }
        budget.used += 1;
    }

    fn emit_formatted_container(
        &mut self,
        content: &str,
        _kind: FormattedSpanKind,
        budget: &mut SpanBudget,
        child_span_limit: usize,
    ) {
        self.flush_text(budget);
        budget.used += 1;
        if !has_link_syntax(content) || budget.used + 1 >= child_span_limit {
            budget.used += 1;
            self.output.push_str(content);
            return;
        }
        let child_sink = PlainAndLinksSink {
            has_pending_text: false,
            links: self.links,
            output: self.output,
        };
        let _ = InlineScanner::new(content, false, child_span_limit, child_sink).scan(budget);
    }

    fn emit_link(&mut self, link: InlineLink, budget: &mut SpanBudget) {
        self.flush_text(budget);
        if let Some(ref label_text) = link.label {
            self.output.push_str(label_text);
        } else {
            self.output.push_str(&link.target_entity_id);
        }
        self.links.push(link);
        budget.used += 1;
    }

    fn flush_text(&mut self, budget: &mut SpanBudget) {
        if self.has_pending_text {
            self.has_pending_text = false;
            budget.used += 1;
        }
    }

    fn has_pending_text(&self) -> bool {
        self.has_pending_text
    }

    fn push_text_char(&mut self, character: char) {
        self.output.push(character);
        self.has_pending_text = true;
    }

    fn push_text_slice(&mut self, slice: &str) {
        if !slice.is_empty() {
            self.output.push_str(slice);
            self.has_pending_text = true;
        }
    }
}

/// AST-building sink collecting structured [`InlineSpan`] nodes for [`parse_inline`].
#[cfg(test)]
struct SpanVecSink {
    spans: Vec<InlineSpan>,
    text_buffer: String,
}

#[cfg(test)]
impl SpanVecSink {
    /// Initializes a span sink with bounded initial plain-text buffer capacity.
    fn with_capacity(text_capacity: usize) -> Self {
        Self {
            spans: Vec::new(),
            text_buffer: String::with_capacity(text_capacity),
        }
    }
}

#[cfg(test)]
impl InlineSink for SpanVecSink {
    fn emit_code(&mut self, content: &str, budget: &mut SpanBudget) {
        self.flush_text(budget);
        self.spans.push(InlineSpan::Code(content.to_owned()));
        budget.used += 1;
    }

    fn emit_external_link(
        &mut self,
        kind: ExternalLinkKind,
        label: Option<&str>,
        target: &str,
        budget: &mut SpanBudget,
    ) {
        self.flush_text(budget);
        self.spans.push(InlineSpan::ExternalLink(ExternalLink {
            kind,
            label: label.map(str::to_owned),
            target: target.to_owned(),
        }));
        budget.used += 1;
    }

    fn emit_formatted_container(
        &mut self,
        content: &str,
        kind: FormattedSpanKind,
        budget: &mut SpanBudget,
        child_span_limit: usize,
    ) {
        self.flush_text(budget);
        budget.used += 1;
        let children = parse_inline_children(content, budget, child_span_limit);
        let span = match kind {
            FormattedSpanKind::Bold => InlineSpan::Bold(children),
            FormattedSpanKind::Highlight => InlineSpan::Highlight(children),
            FormattedSpanKind::Italic => InlineSpan::Italic(children),
            FormattedSpanKind::Strikethrough => InlineSpan::Strikethrough(children),
        };
        self.spans.push(span);
    }

    fn emit_link(&mut self, link: InlineLink, budget: &mut SpanBudget) {
        self.flush_text(budget);
        self.spans.push(InlineSpan::Link(link));
        budget.used += 1;
    }

    fn flush_text(&mut self, budget: &mut SpanBudget) {
        if !self.text_buffer.is_empty() {
            let chunk = std::mem::take(&mut self.text_buffer);
            self.spans.push(InlineSpan::Text(chunk));
            budget.used += 1;
        }
    }

    fn has_pending_text(&self) -> bool {
        !self.text_buffer.is_empty()
    }

    fn push_text_char(&mut self, character: char) {
        self.text_buffer.push(character);
    }

    fn push_text_slice(&mut self, slice: &str) {
        self.text_buffer.push_str(slice);
    }
}

/// Internal single-pass inline scanner state.
struct InlineScanner<'a, S: InlineSink> {
    allow_formatting: bool,
    bare_link_cache: BareLinkCache,
    bold_cache: DelimiterCache,
    close_bracket_cache: DelimiterCache,
    close_paren_cache: DelimiterCache,
    code_cache: DelimiterCache,
    cr_cache: DelimiterCache,
    highlight_close_cache: HighlightCloseCache,
    input: &'a str,
    italic_cache: DelimiterCache,
    link_close_cache: DelimiterCache,
    link_open_cache: DelimiterCache,
    md_link_mid_cache: DelimiterCache,
    newline_cache: DelimiterCache,
    offset: usize,
    open_bracket_cache: DelimiterCache,
    sink: S,
    span_limit: usize,
    strikethrough_cache: DelimiterCache,
}

impl<'a, S: InlineSink> InlineScanner<'a, S> {
    /// Initializes a scanner over `input` with configurable formatting allowance and cumulative span cap.
    const fn new(input: &'a str, allow_formatting: bool, span_limit: usize, sink: S) -> Self {
        Self {
            allow_formatting,
            bare_link_cache: BareLinkCache::new(),
            bold_cache: DelimiterCache::new(),
            close_bracket_cache: DelimiterCache::new(),
            close_paren_cache: DelimiterCache::new(),
            code_cache: DelimiterCache::new(),
            cr_cache: DelimiterCache::new(),
            highlight_close_cache: HighlightCloseCache::new(),
            input,
            italic_cache: DelimiterCache::new(),
            link_close_cache: DelimiterCache::new(),
            link_open_cache: DelimiterCache::new(),
            md_link_mid_cache: DelimiterCache::new(),
            newline_cache: DelimiterCache::new(),
            offset: 0,
            open_bracket_cache: DelimiterCache::new(),
            sink,
            span_limit,
            strikethrough_cache: DelimiterCache::new(),
        }
    }

    /// Advances past the current UTF-8 scalar and any following non-delimiter bytes in one slice push.
    fn advance_plain_run(&mut self) {
        let step = self.input[self.offset..]
            .chars()
            .next()
            .map_or(1, char::len_utf8);
        let search_start = self.offset + step;
        let next_bare = self
            .bare_link_cache
            .find_at_or_after(self.input, search_start);
        let scan_end = next_bare.unwrap_or(self.input.len());
        let next_delimiter = self
            .input
            .as_bytes()
            .get(search_start..scan_end)
            .and_then(|tail| {
                if self.allow_formatting {
                    tail.iter()
                        .position(|byte| matches!(byte, b'[' | b'`' | b'*' | b'~' | b'='))
                } else {
                    tail.iter().position(|byte| *byte == b'[')
                }
            })
            .map_or(scan_end, |relative| search_start + relative);
        if let Some(slice) = self.input.get(self.offset..next_delimiter) {
            self.sink.push_text_slice(slice);
        }
        self.offset = next_delimiter;
    }

    /// Consumes a non-empty `**bold**` span at the current offset (parsing nested links inside),
    /// or consumes `**` as literal plain text when unclosed or empty (`****`).
    fn consume_bold(&mut self, budget: &mut SpanBudget) {
        let content_start = self.offset + 2;
        let Some(close_position) =
            self.bold_cache
                .find_at_or_after(self.input, "**", content_start)
        else {
            self.sink.push_text_slice("**");
            self.offset = content_start;
            return;
        };
        if close_position == content_start {
            self.sink.push_text_slice("**");
            self.offset = content_start;
            return;
        }
        self.push_formatted_container(
            content_start,
            close_position,
            close_position + 2,
            FormattedSpanKind::Bold,
            budget,
        );
    }

    /// Consumes a non-empty `==highlight==` span with non-whitespace flanking guards, or consumes the
    /// exact run of `=` bytes literally when part of `===`/`====`, whitespace-flanked, or unclosed.
    fn consume_highlight(&mut self, budget: &mut SpanBudget) {
        let bytes = self.input.as_bytes();
        let mut run_end = self.offset + 2;
        while bytes.get(run_end) == Some(&b'=') {
            run_end += 1;
        }
        if run_end > self.offset + 2 {
            self.sink.push_text_slice(&self.input[self.offset..run_end]);
            self.offset = run_end;
            return;
        }
        let content_start = run_end;
        let Some(first_char) = self.input[content_start..].chars().next() else {
            self.sink.push_text_slice("==");
            self.offset = content_start;
            return;
        };
        if first_char.is_whitespace() {
            self.sink.push_text_slice("==");
            self.offset = content_start;
            return;
        }
        let Some(close_position) = self
            .highlight_close_cache
            .find_at_or_after(self.input, content_start)
        else {
            self.sink.push_text_slice("==");
            self.offset = content_start;
            return;
        };
        self.push_formatted_container(
            content_start,
            close_position,
            close_position + 2,
            FormattedSpanKind::Highlight,
            budget,
        );
    }

    /// Consumes a non-empty `~~strikethrough~~` span at the current offset (parsing nested links inside),
    /// or consumes `~~` as literal plain text when unclosed or empty (`~~~~`).
    fn consume_strikethrough(&mut self, budget: &mut SpanBudget) {
        let content_start = self.offset + 2;
        let Some(close_position) =
            self.strikethrough_cache
                .find_at_or_after(self.input, "~~", content_start)
        else {
            self.sink.push_text_slice("~~");
            self.offset = content_start;
            return;
        };
        if close_position == content_start {
            self.sink.push_text_slice("~~");
            self.offset = content_start;
            return;
        }
        self.push_formatted_container(
            content_start,
            close_position,
            close_position + 2,
            FormattedSpanKind::Strikethrough,
            budget,
        );
    }

    /// Consumes the remainder of the input as a single plain-text span once span limits are reached.
    fn finish_remaining_as_text(&mut self, budget: &mut SpanBudget) {
        if let Some(tail) = self.input.get(self.offset..) {
            self.sink.push_text_slice(tail);
        }
        self.offset = self.input.len();
        self.sink.flush_text(budget);
    }

    /// Emits a bounded formatted container span wrapping `input[content_start..close_position]`
    /// and advances `offset` to `next_offset`, or falls back to literal text at the span cap.
    fn push_formatted_container(
        &mut self,
        content_start: usize,
        close_position: usize,
        next_offset: usize,
        kind: FormattedSpanKind,
        budget: &mut SpanBudget,
    ) {
        let pending_text = usize::from(self.sink.has_pending_text());
        if budget.used + pending_text + 2 >= self.span_limit {
            self.finish_remaining_as_text(budget);
            return;
        }
        let content = &self.input[content_start..close_position];
        self.sink
            .emit_formatted_container(content, kind, budget, self.span_limit - 1);
        self.offset = next_offset;
    }

    /// Runs the scanner to completion within `budget` and returns the populated sink.
    fn scan(mut self, budget: &mut SpanBudget) -> S {
        while self.offset < self.input.len() {
            let projected_count = budget.used + usize::from(self.sink.has_pending_text());
            if projected_count + 1 >= self.span_limit {
                self.finish_remaining_as_text(budget);
                break;
            }
            self.step(budget);
        }
        self.sink.flush_text(budget);
        self.sink
    }

    /// Inspects the current byte offset and consumes one formatted/link span or one plain-text run.
    fn step(&mut self, budget: &mut SpanBudget) {
        let remaining = &self.input[self.offset..];
        if remaining.starts_with("[[") && self.try_parse_link(budget) {
            return;
        }
        if remaining.starts_with('[') && self.try_parse_markdown_external_link(budget) {
            return;
        }
        if self.allow_formatting {
            if remaining.starts_with('`') && self.try_parse_code(budget) {
                return;
            }
            if remaining.starts_with("**") {
                self.consume_bold(budget);
                return;
            }
            if remaining.starts_with('*') && self.try_parse_italic(budget) {
                return;
            }
            if remaining.starts_with("~~") {
                self.consume_strikethrough(budget);
                return;
            }
            if remaining.starts_with("==") {
                self.consume_highlight(budget);
                return;
            }
        }
        if (remaining.starts_with("https://")
            || remaining.starts_with("http://")
            || remaining.starts_with("file:///"))
            && self.try_parse_bare_external_link(budget)
        {
            return;
        }
        self.advance_plain_run();
    }

    /// Attempts to consume a bare `http://`, `https://`, or `file:///` autolink at the current offset.
    fn try_parse_bare_external_link(&mut self, budget: &mut SpanBudget) -> bool {
        if !is_bare_link_boundary_before(self.input, self.offset) {
            return false;
        }
        let remaining = &self.input[self.offset..];
        let kind = if remaining.starts_with("https://") || remaining.starts_with("http://") {
            ExternalLinkKind::Url
        } else if remaining.starts_with("file:///") {
            ExternalLinkKind::LocalPath
        } else {
            return false;
        };

        let raw_len = scan_bare_link_raw_length(remaining);
        let raw_candidate = &remaining[..raw_len];
        let trimmed = trim_trailing_bare_link_punctuation(raw_candidate);
        let is_valid = match kind {
            ExternalLinkKind::Url => is_valid_http_url(trimmed),
            ExternalLinkKind::LocalPath => is_valid_inline_local_path(trimmed),
        };
        if !is_valid {
            return false;
        }

        self.sink.emit_external_link(kind, None, trimmed, budget);
        self.offset += trimmed.len();
        true
    }

    /// Attempts to consume a non-empty verbatim `` `code` `` span at the current offset.
    fn try_parse_code(&mut self, budget: &mut SpanBudget) -> bool {
        let content_start = self.offset + 1;
        let Some(close_position) = self
            .code_cache
            .find_at_or_after(self.input, "`", content_start)
        else {
            return false;
        };
        if close_position == content_start {
            self.sink.push_text_char('`');
            self.offset = content_start;
            return true;
        }
        let content = &self.input[content_start..close_position];
        self.sink.emit_code(content, budget);
        self.offset = close_position + 1;
        true
    }

    /// Attempts to consume a non-empty `*italic*` span at the current offset (parsing nested links inside).
    fn try_parse_italic(&mut self, budget: &mut SpanBudget) -> bool {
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
        self.push_formatted_container(
            content_start,
            close_position,
            close_position + 1,
            FormattedSpanKind::Italic,
            budget,
        );
        true
    }

    /// Attempts to consume a validated `[[<entity_id>[:<block_id>]*[|<label>]]]` interlink.
    fn try_parse_link(&mut self, budget: &mut SpanBudget) -> bool {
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

        self.sink.emit_link(parsed_link, budget);
        self.offset = close_position + 2;
        true
    }

    /// Attempts to consume a validated Markdown-style `[label](url_or_local_path)` external link.
    fn try_parse_markdown_external_link(&mut self, budget: &mut SpanBudget) -> bool {
        let label_start = self.offset + 1;
        let Some(mid_position) =
            self.md_link_mid_cache
                .find_at_or_after(self.input, "](", label_start)
        else {
            return false;
        };
        if self.has_forbidden_label_delimiter(label_start, mid_position) {
            return false;
        }
        let trimmed_label = self.input[label_start..mid_position].trim();
        if trimmed_label.is_empty() {
            return false;
        }

        let target_start = mid_position + 2;
        if !has_potential_external_link_prefix(&self.input[target_start..]) {
            return false;
        }
        let Some(next_close_paren) =
            self.close_paren_cache
                .find_at_or_after(self.input, ")", target_start)
        else {
            return false;
        };
        if next_close_paren > target_start.saturating_add(MAX_EXTERNAL_TARGET_BYTES) {
            return false;
        }
        let Some(target_end) = find_balanced_link_target_end(self.input, target_start) else {
            return false;
        };
        let target = &self.input[target_start..target_end];
        let kind = if is_valid_http_url(target) {
            ExternalLinkKind::Url
        } else if is_valid_inline_local_path(target) {
            ExternalLinkKind::LocalPath
        } else {
            return false;
        };

        self.sink
            .emit_external_link(kind, Some(trimmed_label), target, budget);
        self.offset = target_end + 1;
        true
    }

    /// Returns true in amortized `O(1)` time when `[label_start..mid_position)` contains `[`, `]`, `\n`, or `\r`.
    fn has_forbidden_label_delimiter(&mut self, label_start: usize, mid_position: usize) -> bool {
        if self
            .open_bracket_cache
            .find_at_or_after(self.input, "[", label_start)
            .is_some_and(|position| position < mid_position)
        {
            return true;
        }
        if self
            .close_bracket_cache
            .find_at_or_after(self.input, "]", label_start)
            .is_some_and(|position| position < mid_position)
        {
            return true;
        }
        if self
            .newline_cache
            .find_at_or_after(self.input, "\n", label_start)
            .is_some_and(|position| position < mid_position)
        {
            return true;
        }
        self.cr_cache
            .find_at_or_after(self.input, "\r", label_start)
            .is_some_and(|position| position < mid_position)
    }
}

/// Parses an inline string into bounded [`InlineSpan`] values in a single `O(N)` pass.
#[cfg(test)]
#[must_use]
pub fn parse_inline(input: &str) -> Vec<InlineSpan> {
    if input.is_empty() {
        return Vec::new();
    }
    if !has_inline_syntax(input) {
        return vec![InlineSpan::Text(input.to_owned())];
    }
    let mut budget = SpanBudget::new();
    let sink = SpanVecSink::with_capacity(input.len().min(INITIAL_TEXT_BUFFER_CAPACITY));
    InlineScanner::new(input, true, MAX_INLINE_SPANS, sink)
        .scan(&mut budget)
        .spans
}

/// Streams readable plain text into `output` and extracts all valid `NOM-ADDR-001` interlinks
/// into `links` in a single `O(N)` pass without allocating intermediate AST nodes.
pub(crate) fn extract_plain_text_and_links_into(
    input: &str,
    output: &mut String,
    links: &mut Vec<InlineLink>,
) {
    if input.is_empty() {
        return;
    }
    if !has_inline_syntax(input) {
        output.push_str(input);
        return;
    }
    let mut budget = SpanBudget::new();
    let sink = PlainAndLinksSink {
        has_pending_text: false,
        links,
        output,
    };
    let _ = InlineScanner::new(input, true, MAX_INLINE_SPANS, sink).scan(&mut budget);
}

/// Projects readable plain text and extracts all valid `NOM-ADDR-001` interlinks in one pass.
#[cfg(test)]
#[must_use]
fn extract_plain_text_and_links(input: &str) -> (String, Vec<InlineLink>) {
    if !has_inline_syntax(input) {
        return (input.to_owned(), Vec::new());
    }
    let mut output = String::with_capacity(input.len());
    let mut links = Vec::new();
    extract_plain_text_and_links_into(input, &mut output, &mut links);
    (output, links)
}

/// Returns the byte start of `http://`, `https://`, or `file:///` immediately preceding `separator`.
fn bare_scheme_start_before(input: &str, separator: usize) -> Option<usize> {
    let prefix = &input[..separator];
    if separator >= 5 && prefix.ends_with("https") {
        return Some(separator - 5);
    }
    if separator >= 4 && prefix.ends_with("http") {
        return Some(separator - 4);
    }
    if separator >= 4
        && prefix.ends_with("file")
        && input.as_bytes().get(separator + 3) == Some(&b'/')
    {
        return Some(separator - 4);
    }
    None
}

/// Scans forward from `target_start` for a balanced closing `)` within [`MAX_EXTERNAL_TARGET_BYTES`].
fn find_balanced_link_target_end(input: &str, target_start: usize) -> Option<usize> {
    let bytes = input.as_bytes();
    let max_end = target_start
        .saturating_add(MAX_EXTERNAL_TARGET_BYTES + 1)
        .min(bytes.len());
    let mut paren_depth: usize = 0;
    let mut cursor = target_start;
    while cursor < max_end {
        match bytes[cursor] {
            b'\n' | b'\r' => return None,
            b'(' => paren_depth = paren_depth.saturating_add(1),
            b')' => {
                if paren_depth == 0 {
                    return Some(cursor);
                }
                paren_depth -= 1;
            }
            _ => {}
        }
        cursor += 1;
    }
    None
}

/// Returns true in `O(1)` when `candidate` begins with any valid Markdown external link prefix
/// (`http://`, `https://`, `file:///`, `/`, `~`, or `X:/` / `X:\`).
fn has_potential_external_link_prefix(candidate: &str) -> bool {
    let bytes = candidate.as_bytes();
    matches!(bytes.first(), Some(b'/' | b'~'))
        || candidate.starts_with("http://")
        || candidate.starts_with("https://")
        || candidate.starts_with("file:///")
        || (bytes.len() >= 3
            && bytes[0].is_ascii_alphabetic()
            && bytes[1] == b':'
            && matches!(bytes[2], b'/' | b'\\'))
}

/// Returns true when `input` may contain inline formatting, canonical links, or external links
/// in a single non-allocating byte pass.
fn has_inline_syntax(input: &str) -> bool {
    let bytes = input.as_bytes();
    let len = bytes.len();
    let mut index: usize = 0;
    while index < len {
        match bytes[index] {
            b'[' | b'`' | b'*' => return true,
            b'~' if index + 1 < len && bytes[index + 1] == b'~' => return true,
            b'=' if index + 1 < len && bytes[index + 1] == b'=' => return true,
            b':' if index + 2 < len && bytes[index + 1] == b'/' && bytes[index + 2] == b'/' => {
                return true;
            }
            _ => {}
        }
        index += 1;
    }
    false
}

/// Returns true when `input` may contain canonical interlinks or external links (without formatting).
fn has_link_syntax(input: &str) -> bool {
    input.as_bytes().contains(&b'[') || input.contains("://")
}

/// Returns true when `offset` sits at a valid boundary for starting a bare autolink.
fn is_bare_link_boundary_before(input: &str, offset: usize) -> bool {
    let Some(previous) = input[..offset].chars().next_back() else {
        return true;
    };
    !(previous.is_alphanumeric() || matches!(previous, '_' | '-' | '.' | '/' | ':'))
}

/// Returns true when a Unicode scalar immediately precedes `offset` and is not whitespace.
fn is_non_whitespace_before(input: &str, offset: usize) -> bool {
    input
        .get(..offset)
        .and_then(|prefix| prefix.chars().next_back())
        .is_some_and(|character| !character.is_whitespace())
}

/// Parses bounded link-only child spans inside a formatted inline container (`**`, `*`, `~~`, `==`).
#[cfg(test)]
fn parse_inline_children(
    content: &str,
    budget: &mut SpanBudget,
    child_span_limit: usize,
) -> Vec<InlineSpan> {
    if !has_link_syntax(content) || budget.used + 1 >= child_span_limit {
        budget.used += 1;
        return vec![InlineSpan::Text(content.to_owned())];
    }
    let sink = SpanVecSink::with_capacity(content.len().min(INITIAL_TEXT_BUFFER_CAPACITY));
    InlineScanner::new(content, false, child_span_limit, sink)
        .scan(budget)
        .spans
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

/// Scans the maximum contiguous raw byte length of a bare autolink candidate up to the byte cap.
fn scan_bare_link_raw_length(remaining: &str) -> usize {
    let bytes = remaining.as_bytes();
    let limit = bytes.len().min(MAX_EXTERNAL_TARGET_BYTES + 16);
    let mut index: usize = 0;
    while index < limit {
        let byte = bytes[index];
        if byte <= 0x20 || byte == 0x7F || matches!(byte, b'<' | b'>' | b'"' | b'\'' | b'`') {
            break;
        }
        index += 1;
    }
    while index > 0 && !remaining.is_char_boundary(index) {
        index -= 1;
    }
    index
}

/// Trims trailing sentence punctuation and unmatched closing brackets from a bare autolink slice.
fn trim_trailing_bare_link_punctuation(raw: &str) -> &str {
    let mut end = raw.len();
    while end > 0 {
        let current = &raw[..end];
        let last = current.as_bytes()[end - 1];
        if matches!(last, b'.' | b',' | b';' | b':' | b'!' | b'?') {
            end -= 1;
            continue;
        }
        let unbalanced_close = match last {
            b')' => has_excess_closing_byte(current, b'(', b')'),
            b']' => has_excess_closing_byte(current, b'[', b']'),
            b'}' => has_excess_closing_byte(current, b'{', b'}'),
            _ => false,
        };
        if unbalanced_close {
            end -= 1;
            continue;
        }
        break;
    }
    &raw[..end]
}

/// Returns true when `slice` contains strictly more `close` bytes than `open` bytes.
fn has_excess_closing_byte(slice: &str, open: u8, close: u8) -> bool {
    let mut open_count: usize = 0;
    let mut close_count: usize = 0;
    for &byte in slice.as_bytes() {
        if byte == open {
            open_count += 1;
        } else if byte == close {
            close_count += 1;
        }
    }
    close_count > open_count
}

#[cfg(test)]
mod tests {
    use super::*;

    fn count_total_spans(spans: &[InlineSpan]) -> usize {
        spans
            .iter()
            .map(|span| match span {
                InlineSpan::Bold(children)
                | InlineSpan::Highlight(children)
                | InlineSpan::Italic(children)
                | InlineSpan::Strikethrough(children) => 1 + count_total_spans(children),
                InlineSpan::Code(_)
                | InlineSpan::ExternalLink(_)
                | InlineSpan::Link(_)
                | InlineSpan::Text(_) => 1,
            })
            .sum()
    }

    fn reference_plain_text_from_spans(spans: &[InlineSpan]) -> String {
        let mut output = String::new();
        for span in spans {
            match span {
                InlineSpan::Bold(children)
                | InlineSpan::Highlight(children)
                | InlineSpan::Italic(children)
                | InlineSpan::Strikethrough(children) => {
                    output.push_str(&reference_plain_text_from_spans(children));
                }
                InlineSpan::Code(text) | InlineSpan::Text(text) => output.push_str(text),
                InlineSpan::ExternalLink(link) => {
                    if let Some(label) = &link.label {
                        output.push_str(label);
                    } else {
                        output.push_str(&link.target);
                    }
                }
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
            match span {
                InlineSpan::Bold(children)
                | InlineSpan::Highlight(children)
                | InlineSpan::Italic(children)
                | InlineSpan::Strikethrough(children) => {
                    links.extend(reference_links_from_spans(children));
                }
                InlineSpan::Link(link) => links.push(link.clone()),
                InlineSpan::Code(_) | InlineSpan::ExternalLink(_) | InlineSpan::Text(_) => {}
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
                InlineSpan::Bold(vec![InlineSpan::Text("bold".into())]),
                InlineSpan::Text(", ".into()),
                InlineSpan::Italic(vec![InlineSpan::Text("italic".into())]),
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
    fn parse_inline_supports_nested_internal_and_external_links_inside_bold_and_italic() {
        let input = "**See [[4wElC0mE1a|Home]] and [Docs](https://example.com/spec)**, *also [[5cOrEdEs1g:b1]] and https://rust-lang.org*, and `[[6tSkMv01aB]] https://ignored.example`.";
        let spans = parse_inline(input);

        assert_eq!(
            spans,
            vec![
                InlineSpan::Bold(vec![
                    InlineSpan::Text("See ".into()),
                    InlineSpan::Link(InlineLink {
                        label: Some("Home".into()),
                        target_block_path: None,
                        target_entity_id: "4wElC0mE1a".into(),
                    }),
                    InlineSpan::Text(" and ".into()),
                    InlineSpan::ExternalLink(ExternalLink {
                        kind: ExternalLinkKind::Url,
                        label: Some("Docs".into()),
                        target: "https://example.com/spec".into(),
                    }),
                ]),
                InlineSpan::Text(", ".into()),
                InlineSpan::Italic(vec![
                    InlineSpan::Text("also ".into()),
                    InlineSpan::Link(InlineLink {
                        label: None,
                        target_block_path: Some("b1".into()),
                        target_entity_id: "5cOrEdEs1g".into(),
                    }),
                    InlineSpan::Text(" and ".into()),
                    InlineSpan::ExternalLink(ExternalLink {
                        kind: ExternalLinkKind::Url,
                        label: None,
                        target: "https://rust-lang.org".into(),
                    }),
                ]),
                InlineSpan::Text(", and ".into()),
                InlineSpan::Code("[[6tSkMv01aB]] https://ignored.example".into()),
                InlineSpan::Text(".".into()),
            ]
        );

        let (plain_text, links) = extract_plain_text_and_links(input);
        assert_eq!(
            plain_text,
            "See Home and Docs, also 5cOrEdEs1g and https://rust-lang.org, and [[6tSkMv01aB]] https://ignored.example."
        );
        assert_eq!(
            links,
            vec![
                InlineLink {
                    label: Some("Home".into()),
                    target_block_path: None,
                    target_entity_id: "4wElC0mE1a".into(),
                },
                InlineLink {
                    label: None,
                    target_block_path: Some("b1".into()),
                    target_entity_id: "5cOrEdEs1g".into(),
                },
            ]
        );
    }

    #[test]
    fn parse_inline_handles_external_urls_local_paths_punctuation_and_rejects_unsafe_schemes() {
        let input = "Visit [Wiki](https://en.wikipedia.org/wiki/Rust_(programming_language)), (https://example.com/a?x=1). Open [Folder](/home/stefan/My Docs), [Home](~/Notes), [Win](C:/Users/Stefan/Docs), and file:///home/stefan/My%20Docs.";
        let spans = parse_inline(input);
        assert_eq!(
            spans,
            vec![
                InlineSpan::Text("Visit ".into()),
                InlineSpan::ExternalLink(ExternalLink {
                    kind: ExternalLinkKind::Url,
                    label: Some("Wiki".into()),
                    target: "https://en.wikipedia.org/wiki/Rust_(programming_language)".into(),
                }),
                InlineSpan::Text(", (".into()),
                InlineSpan::ExternalLink(ExternalLink {
                    kind: ExternalLinkKind::Url,
                    label: None,
                    target: "https://example.com/a?x=1".into(),
                }),
                InlineSpan::Text("). Open ".into()),
                InlineSpan::ExternalLink(ExternalLink {
                    kind: ExternalLinkKind::LocalPath,
                    label: Some("Folder".into()),
                    target: "/home/stefan/My Docs".into(),
                }),
                InlineSpan::Text(", ".into()),
                InlineSpan::ExternalLink(ExternalLink {
                    kind: ExternalLinkKind::LocalPath,
                    label: Some("Home".into()),
                    target: "~/Notes".into(),
                }),
                InlineSpan::Text(", ".into()),
                InlineSpan::ExternalLink(ExternalLink {
                    kind: ExternalLinkKind::LocalPath,
                    label: Some("Win".into()),
                    target: "C:/Users/Stefan/Docs".into(),
                }),
                InlineSpan::Text(", and ".into()),
                InlineSpan::ExternalLink(ExternalLink {
                    kind: ExternalLinkKind::LocalPath,
                    label: None,
                    target: "file:///home/stefan/My%20Docs".into(),
                }),
                InlineSpan::Text(".".into()),
            ]
        );

        let unsafe_cases = [
            "[xss](javascript:alert(1))",
            "[data](data:text/html,hi)",
            "[auth](https://user:pass@example.com)",
            "[trav](/home/../etc/passwd)",
            "[unc](//server/share)",
            "[remote](file://evil.example/share)",
            "[rel](notes/local.md)",
            "Plain /usr/local/bin path is not autolinked",
            "Prefix foohttps://example.com is not autolinked",
        ];
        for unsafe_input in unsafe_cases {
            let parsed = parse_inline(unsafe_input);
            assert_eq!(
                parsed,
                vec![InlineSpan::Text(unsafe_input.into())],
                "unsafe or non-link input must stay literal text: `{unsafe_input}`"
            );
        }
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
    fn parse_inline_enforces_total_span_bound_and_linear_time_on_adversarial_delimiters() {
        let many_links = "[[4wElC0mE1a]] ".repeat(MAX_INLINE_SPANS + 20);
        let spans = parse_inline(&many_links);
        assert!(
            count_total_spans(&spans) <= MAX_INLINE_SPANS,
            "total span count {} exceeded MAX_INLINE_SPANS",
            count_total_spans(&spans)
        );

        let many_bold_links = "**[[4wElC0mE1a]]** ".repeat(MAX_INLINE_SPANS + 20);
        let bold_spans = parse_inline(&many_bold_links);
        assert!(
            count_total_spans(&bold_spans) <= MAX_INLINE_SPANS,
            "nested total span count {} exceeded MAX_INLINE_SPANS",
            count_total_spans(&bold_spans)
        );

        let adversarial = format!(
            "{}{}{}{}",
            "*".repeat(20_000),
            "`".repeat(20_000),
            "[[".repeat(20_000),
            "[a]((".repeat(5_000),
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
            "See **bold**, *italic*, ~~struck~~, ==marked==, `code`, [[4wElC0mE1a]], [[5cOrEdEs1g:b1pR0p|Übersicht 🚀]].",
            "UTF-8 adjacent to delimiters: ä**ö**ü*ß*~~é~~==漢==`漢`[[4wElC0mE1a|日本語]]🚀",
            "Code suppresses links: `[[4wElC0mE1a]]` while **[[4wElC0mE1a]]**, *[[5cOrEdEs1g|Ref]]*, ~~[[4wElC0mE1a]]~~, and ==[[5cOrEdEs1g|Key]]== extract.",
            "External links: **[Spec](https://example.com)**, *file:///tmp/demo*, ~~[Old](https://example.org/old)~~, ==https://example.com/key==, and [Dir](/tmp/a).",
            "Equations and guards: a == 1 and b == 2, a === b, ==start a == 1 end==, ~50, ~~unclosed, and ====",
            "🚀https://example.com/utf8-adjacent",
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
                InlineSpan::Italic(vec![InlineSpan::Text("urgent".into())]),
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
                InlineSpan::Italic(vec![InlineSpan::Text("italic".into())]),
            ]
        );
    }

    #[test]
    fn bare_url_adjacent_to_multibyte_utf8_scalar_parses_cleanly() {
        assert_eq!(
            parse_inline("🚀https://example.com/utf8-adjacent"),
            vec![
                InlineSpan::Text("🚀".into()),
                InlineSpan::ExternalLink(ExternalLink {
                    kind: ExternalLinkKind::Url,
                    label: None,
                    target: "https://example.com/utf8-adjacent".into(),
                }),
            ]
        );
        assert_eq!(
            parse_inline("ühttps://example.com/no-boundary"),
            vec![InlineSpan::Text("ühttps://example.com/no-boundary".into())]
        );
    }

    #[test]
    fn parse_inline_supports_strikethrough_and_highlight_with_nested_links_and_guards() {
        let input = "Drop ~~old [[4wElC0mE1a|Legacy]] and [Ref](https://example.com/old)~~ and keep ==key [[5cOrEdEs1g:b1]] and https://example.org/key== plus `~~verbatim~~ ==verbatim==`.";
        let spans = parse_inline(input);
        assert_eq!(
            spans,
            vec![
                InlineSpan::Text("Drop ".into()),
                InlineSpan::Strikethrough(vec![
                    InlineSpan::Text("old ".into()),
                    InlineSpan::Link(InlineLink {
                        label: Some("Legacy".into()),
                        target_block_path: None,
                        target_entity_id: "4wElC0mE1a".into(),
                    }),
                    InlineSpan::Text(" and ".into()),
                    InlineSpan::ExternalLink(ExternalLink {
                        kind: ExternalLinkKind::Url,
                        label: Some("Ref".into()),
                        target: "https://example.com/old".into(),
                    }),
                ]),
                InlineSpan::Text(" and keep ".into()),
                InlineSpan::Highlight(vec![
                    InlineSpan::Text("key ".into()),
                    InlineSpan::Link(InlineLink {
                        label: None,
                        target_block_path: Some("b1".into()),
                        target_entity_id: "5cOrEdEs1g".into(),
                    }),
                    InlineSpan::Text(" and ".into()),
                    InlineSpan::ExternalLink(ExternalLink {
                        kind: ExternalLinkKind::Url,
                        label: None,
                        target: "https://example.org/key".into(),
                    }),
                ]),
                InlineSpan::Text(" plus ".into()),
                InlineSpan::Code("~~verbatim~~ ==verbatim==".into()),
                InlineSpan::Text(".".into()),
            ]
        );

        let (plain_text, links) = extract_plain_text_and_links(input);
        assert_eq!(
            plain_text,
            "Drop old Legacy and Ref and keep key 5cOrEdEs1g and https://example.org/key plus ~~verbatim~~ ==verbatim==."
        );
        assert_eq!(links.len(), 2);

        // No cross-nesting across formatting delimiters.
        assert_eq!(
            parse_inline("~~**raw** ==raw==~~ ==**raw** ~~raw~~=="),
            vec![
                InlineSpan::Strikethrough(vec![InlineSpan::Text("**raw** ==raw==".into())]),
                InlineSpan::Text(" ".into()),
                InlineSpan::Highlight(vec![InlineSpan::Text("**raw** ~~raw~~".into())]),
            ]
        );

        // Flanking, equality, tilde, and empty delimiter guards stay strictly literal.
        let literal_cases = [
            "~50 meters~",
            "~/Notes",
            "unclosed ~~text",
            "~~~~",
            "~~~",
            "a = b",
            "a == b",
            "a == 1 and b == 2",
            "a === 1 && b === 2",
            "a===b===c",
            "====",
            "== spaced ==",
            "== leading space==",
            "==trailing space ==",
            "==\nmultiline\n==",
            "===foo==",
            "==foo===",
            "==foo=====",
            "approx~",
            "x=",
            "http:",
            "http:/",
        ];
        for case in literal_cases {
            assert_eq!(
                parse_inline(case),
                vec![InlineSpan::Text(case.into())],
                "non-formatting delimiter input must stay literal text: `{case}`"
            );
        }
        assert_eq!(
            parse_inline("~~a~~"),
            vec![InlineSpan::Strikethrough(vec![InlineSpan::Text(
                "a".into()
            )])]
        );
        assert_eq!(
            parse_inline("==a=="),
            vec![InlineSpan::Highlight(vec![InlineSpan::Text("a".into())])]
        );

        // Mixed literal `==` operators alongside real highlights and UTF-8 / emoji boundaries.
        assert_eq!(
            parse_inline("a == 1 and ==real mark== and ==start a == 1 end== and ä==🚀==ü ~~🚀~~"),
            vec![
                InlineSpan::Text("a == 1 and ".into()),
                InlineSpan::Highlight(vec![InlineSpan::Text("real mark".into())]),
                InlineSpan::Text(" and ".into()),
                InlineSpan::Highlight(vec![InlineSpan::Text("start a == 1 end".into())]),
                InlineSpan::Text(" and ä".into()),
                InlineSpan::Highlight(vec![InlineSpan::Text("🚀".into())]),
                InlineSpan::Text("ü ".into()),
                InlineSpan::Strikethrough(vec![InlineSpan::Text("🚀".into())]),
            ]
        );

        // Unclosed `~~` and `==` still allow subsequent links to parse.
        assert_eq!(
            parse_inline("~~open [[4wElC0mE1a]] ==open [[5cOrEdEs1g]]"),
            vec![
                InlineSpan::Text("~~open ".into()),
                InlineSpan::Link(InlineLink {
                    label: None,
                    target_block_path: None,
                    target_entity_id: "4wElC0mE1a".into(),
                }),
                InlineSpan::Text(" ==open ".into()),
                InlineSpan::Link(InlineLink {
                    label: None,
                    target_block_path: None,
                    target_entity_id: "5cOrEdEs1g".into(),
                }),
            ]
        );

        // Span budget and O(N) adversarial inputs stay bounded and linear.
        let many_struck = "~~[[4wElC0mE1a]]~~ ".repeat(MAX_INLINE_SPANS + 20);
        assert!(count_total_spans(&parse_inline(&many_struck)) <= MAX_INLINE_SPANS);
        let many_highlighted = "==[[4wElC0mE1a]]== ".repeat(MAX_INLINE_SPANS + 20);
        assert!(count_total_spans(&parse_inline(&many_highlighted)) <= MAX_INLINE_SPANS);

        let adversarial = format!(
            "{}{}{}{})",
            "~".repeat(20_000),
            "=".repeat(20_000),
            "==x ".repeat(10_000),
            "[a](".repeat(15_000),
        );
        assert_eq!(
            parse_inline(&adversarial),
            vec![InlineSpan::Text(adversarial)]
        );
    }
}
