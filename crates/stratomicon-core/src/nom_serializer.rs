// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Canonical deterministic `.nom` serializer and source formatter.

use std::fmt::Write;

use crate::config_types::{DEFAULT_EDITOR_TAB_WIDTH, MAX_EDITOR_TAB_WIDTH, MIN_EDITOR_TAB_WIDTH};
use crate::error::CoreError;
use crate::model::{
    BlockPayload, ChecklistItem, CustomBlockEntry, NomBlock, NomDocument, PropertyEntry, QueryBlock,
};
use crate::nom_parser::parse_nom_document;

/// One parsed line entry collected by the comment-preserving `.nom` source formatter.
enum FormattedEntry {
    Blank,
    Comment(String),
    Line {
        code: String,
        comment: Option<String>,
    },
}

/// Precomputed single- and double-depth ASCII space indentation strings.
struct IndentLevels {
    level_one: String,
    level_two: String,
}

impl IndentLevels {
    /// Builds reusable indentation prefixes for `indent_width` spaces per nesting depth.
    fn new(indent_width: usize) -> Self {
        let clamped = normalize_indent_width(indent_width);
        Self {
            level_one: " ".repeat(clamped),
            level_two: " ".repeat(clamped * 2),
        }
    }

    /// Returns the indentation prefix corresponding to nesting `depth` (`0`, `1`, or `2`).
    fn for_depth(&self, depth: usize) -> &str {
        match depth {
            0 => "",
            1 => self.level_one.as_str(),
            _ => self.level_two.as_str(),
        }
    }
}

/// Mutable emission state tracked while writing formatted `.nom` lines.
struct FormatEmitter {
    depth: usize,
    has_emitted_any: bool,
    indents: IndentLevels,
    output: String,
    pending_blank: bool,
    previous_opened_brace: bool,
    previous_was_comment: bool,
}

impl FormatEmitter {
    /// Creates a new formatter output emitter preallocated for `source_len` bytes.
    fn new(source_len: usize, indent_width: usize) -> Self {
        Self {
            depth: 0,
            has_emitted_any: false,
            indents: IndentLevels::new(indent_width),
            output: String::with_capacity(source_len + 64),
            pending_blank: false,
            previous_opened_brace: false,
            previous_was_comment: false,
        }
    }

    /// Appends a single comment line while keeping block-attached comment groups separated cleanly.
    fn emit_comment(&mut self, text: &str, precedes_block: bool) {
        let needs_block_gap = self.depth == 1
            && precedes_block
            && self.has_emitted_any
            && !self.previous_opened_brace
            && !self.previous_was_comment;
        if (self.pending_blank || needs_block_gap)
            && self.has_emitted_any
            && !self.previous_opened_brace
        {
            self.output.push('\n');
        }
        self.pending_blank = false;
        self.output.push_str(self.indents.for_depth(self.depth));
        self.output.push_str(text);
        self.output.push('\n');
        self.has_emitted_any = true;
        self.previous_opened_brace = false;
        self.previous_was_comment = true;
    }

    /// Appends one code line with optional trailing comment and updates nesting depth.
    fn emit_code_line(&mut self, code: &str, comment: Option<&str>) {
        if code == "}" {
            self.depth = self.depth.saturating_sub(1);
            self.pending_blank = false;
            self.write_indented_line(code, comment);
            self.previous_opened_brace = false;
            self.previous_was_comment = false;
            return;
        }

        let needs_block_gap = self.depth == 1
            && code.starts_with("block ")
            && self.has_emitted_any
            && !self.previous_opened_brace
            && !self.previous_was_comment;
        if (self.pending_blank || needs_block_gap)
            && self.has_emitted_any
            && !self.previous_opened_brace
        {
            self.output.push('\n');
        }
        self.pending_blank = false;
        self.write_indented_line(code, comment);
        let opened_brace = code.ends_with('{');
        if opened_brace {
            self.depth += 1;
        }
        self.previous_opened_brace = opened_brace;
        self.previous_was_comment = false;
    }

    /// Writes `code` and optional trailing `comment` at the active indentation depth.
    fn write_indented_line(&mut self, code: &str, comment: Option<&str>) {
        self.output.push_str(self.indents.for_depth(self.depth));
        self.output.push_str(code);
        if let Some(comment_text) = comment {
            self.output.push(' ');
            self.output.push_str(comment_text);
        }
        self.output.push('\n');
        self.has_emitted_any = true;
    }
}

/// Serializes a validated [`NomDocument`] into canonical plain-text `.nom` format using 4-space indentation.
///
/// # Errors
///
/// Returns [`CoreError`] when the document fails structural or identifier validation.
pub fn serialize_nom_document(document: &NomDocument) -> Result<String, CoreError> {
    serialize_nom_document_with_indent(document, DEFAULT_EDITOR_TAB_WIDTH)
}

/// Formats valid `.nom` source text cleanly using `indent_width` ASCII spaces per nesting level.
///
/// Comment-free documents use deterministic canonical serialization; documents containing `#`
/// comments preserve those comments while normalizing indentation, spacing, and block layout.
///
/// # Errors
///
/// Returns [`CoreError`] when `raw_source` fails `.nom` parsing or structural validation.
pub(crate) fn format_nom_source(
    raw_source: &str,
    indent_width: usize,
) -> Result<String, CoreError> {
    let document = parse_nom_document(raw_source)?;
    let clamped_width = normalize_indent_width(indent_width);
    if !source_has_comments(raw_source) {
        return serialize_nom_document_with_indent(&document, clamped_width);
    }

    let formatted = format_commented_nom_source(raw_source, clamped_width);
    match parse_nom_document(&formatted) {
        Ok(reparsed) if reparsed == document => Ok(formatted),
        _ => serialize_nom_document_with_indent(&document, clamped_width),
    }
}

/// Serializes a validated [`NomDocument`] into canonical plain-text `.nom` format with `indent_width` spaces.
///
/// # Errors
///
/// Returns [`CoreError`] when the document fails structural or identifier validation.
pub(crate) fn serialize_nom_document_with_indent(
    document: &NomDocument,
    indent_width: usize,
) -> Result<String, CoreError> {
    document.validate()?;

    let indents = IndentLevels::new(indent_width);
    let mut output = String::with_capacity(256 + document.blocks.len() * 128);
    output.push_str("document ");
    write_quoted(&mut output, &document.id);
    output.push_str(" {\n");

    write_single_directive(
        &mut output,
        &indents.level_one,
        "kind",
        document.kind.as_str(),
    );
    if let Some(template_id) = &document.template_id {
        write_single_directive(&mut output, &indents.level_one, "template", template_id);
    }
    if !document.tags.is_empty() {
        write_tags_directive(&mut output, &indents.level_one, &document.tags);
    }

    for block in &document.blocks {
        output.push('\n');
        write_block(&mut output, &indents, block);
    }

    output.push_str("}\n");
    Ok(output)
}

/// Splits one raw line into normalized code/comment entries without interpreting quoted characters.
fn collect_line_entries(clean_line: &str, entries: &mut Vec<FormattedEntry>) {
    let (code_slice, comment_slice) = split_code_and_comment(clean_line);
    let comment = comment_slice.map(|text| text.trim_end().to_owned());
    if code_slice.trim().is_empty() {
        match comment {
            Some(comment_text) => entries.push(FormattedEntry::Comment(comment_text)),
            None => entries.push(FormattedEntry::Blank),
        }
        return;
    }

    let fragments = split_inline_braces(code_slice);
    let last_index = fragments.len().saturating_sub(1);
    for (index, fragment) in fragments.into_iter().enumerate() {
        let normalized_code = normalize_code_spacing(&fragment);
        if normalized_code.is_empty() {
            continue;
        }
        let trailing_comment = if index == last_index {
            comment.clone()
        } else {
            None
        };
        entries.push(FormattedEntry::Line {
            code: normalized_code,
            comment: trailing_comment,
        });
    }
}

/// Returns true when the next non-comment entry after `start_index` opens a `block` directive.
fn comment_precedes_block(entries: &[FormattedEntry], start_index: usize) -> bool {
    for entry in entries.iter().skip(start_index + 1) {
        match entry {
            FormattedEntry::Comment(_) => {}
            FormattedEntry::Blank => return false,
            FormattedEntry::Line { code, .. } => return code.starts_with("block "),
        }
    }
    false
}

/// Formats valid `.nom` source text containing `#` comments in a single quote-aware pass.
fn format_commented_nom_source(raw_source: &str, indent_width: usize) -> String {
    let mut entries = Vec::new();
    for raw_line in raw_source.split('\n') {
        let clean_line = raw_line.strip_suffix('\r').unwrap_or(raw_line);
        collect_line_entries(clean_line, &mut entries);
    }

    let mut emitter = FormatEmitter::new(raw_source.len(), indent_width);
    for (index, entry) in entries.iter().enumerate() {
        match entry {
            FormattedEntry::Blank => {
                if emitter.has_emitted_any {
                    emitter.pending_blank = true;
                }
            }
            FormattedEntry::Comment(text) => {
                let precedes_block = comment_precedes_block(&entries, index);
                emitter.emit_comment(text, precedes_block);
            }
            FormattedEntry::Line { code, comment } => {
                emitter.emit_code_line(code, comment.as_deref());
            }
        }
    }
    emitter.output
}

/// Normalizes horizontal spacing outside quoted strings to single ASCII spaces.
fn normalize_code_spacing(raw_code: &str) -> String {
    let mut output = String::with_capacity(raw_code.len());
    let mut in_string = false;
    let mut escaped = false;
    let mut pending_space = false;

    for character in raw_code.chars() {
        if in_string {
            output.push(character);
            if escaped {
                escaped = false;
            } else if character == '\\' {
                escaped = true;
            } else if character == '"' {
                in_string = false;
            }
            continue;
        }
        if character == ' ' || character == '\t' {
            pending_space = !output.is_empty();
            continue;
        }
        if pending_space {
            output.push(' ');
            pending_space = false;
        }
        if character == '"' {
            in_string = true;
        }
        output.push(character);
    }
    output
}

/// Clamps `indent_width` into `[MIN_EDITOR_TAB_WIDTH, MAX_EDITOR_TAB_WIDTH]`, defaulting `0` to `4`.
const fn normalize_indent_width(indent_width: usize) -> usize {
    if indent_width == 0 {
        DEFAULT_EDITOR_TAB_WIDTH
    } else if indent_width < MIN_EDITOR_TAB_WIDTH {
        MIN_EDITOR_TAB_WIDTH
    } else if indent_width > MAX_EDITOR_TAB_WIDTH {
        MAX_EDITOR_TAB_WIDTH
    } else {
        indent_width
    }
}

/// Returns true when `raw_source` contains at least one `#` comment outside quoted strings.
fn source_has_comments(raw_source: &str) -> bool {
    let mut in_string = false;
    let mut escaped = false;
    for byte in raw_source.bytes() {
        if in_string {
            if escaped {
                escaped = false;
            } else if byte == b'\\' {
                escaped = true;
            } else if byte == b'"' {
                in_string = false;
            }
            continue;
        }
        if byte == b'"' {
            in_string = true;
        } else if byte == b'#' {
            return true;
        }
    }
    false
}

/// Separates the code prefix from an unquoted `#` trailing comment on a single line.
fn split_code_and_comment(line: &str) -> (&str, Option<&str>) {
    let mut in_string = false;
    let mut escaped = false;
    for (byte_index, byte) in line.bytes().enumerate() {
        if in_string {
            if escaped {
                escaped = false;
            } else if byte == b'\\' {
                escaped = true;
            } else if byte == b'"' {
                in_string = false;
            }
            continue;
        }
        if byte == b'"' {
            in_string = true;
        } else if byte == b'#' {
            return (&line[..byte_index], Some(&line[byte_index..]));
        }
    }
    (line, None)
}

/// Splits unquoted inline `{` and `}` punctuation onto distinct logical lines.
fn split_inline_braces(code: &str) -> Vec<String> {
    let mut fragments = Vec::new();
    let mut current = String::with_capacity(code.len());
    let mut in_string = false;
    let mut escaped = false;

    for character in code.chars() {
        if in_string {
            current.push(character);
            if escaped {
                escaped = false;
            } else if character == '\\' {
                escaped = true;
            } else if character == '"' {
                in_string = false;
            }
            continue;
        }
        match character {
            '"' => {
                in_string = true;
                current.push(character);
            }
            '{' => {
                if !current.trim().is_empty() && !current.ends_with(' ') {
                    current.push(' ');
                }
                current.push('{');
                fragments.push(std::mem::take(&mut current));
            }
            '}' => {
                if !current.trim().is_empty() {
                    fragments.push(std::mem::take(&mut current));
                }
                fragments.push("}".to_owned());
            }
            _ => current.push(character),
        }
    }
    if !current.trim().is_empty() {
        fragments.push(current);
    }
    fragments
}

/// Writes one building block in canonical `.nom` syntax.
fn write_block(output: &mut String, indents: &IndentLevels, block: &NomBlock) {
    output.push_str(&indents.level_one);
    output.push_str("block ");
    write_quoted(output, &block.id);
    output.push(' ');
    output.push_str(block.payload.type_name());
    output.push_str(" {\n");
    write_block_payload(output, &indents.level_two, &block.payload);
    output.push_str(&indents.level_one);
    output.push_str("}\n");
}

/// Dispatches canonical serialization of a block payload's body statements.
fn write_block_payload(output: &mut String, indent: &str, payload: &BlockPayload) {
    match payload {
        BlockPayload::Callout {
            body,
            heading,
            tone,
        } => {
            write_single_directive(output, indent, "tone", tone.as_str());
            write_single_directive(output, indent, "heading", heading);
            write_single_directive(output, indent, "body", body);
        }
        BlockPayload::Checklist { items } => write_checklist_items(output, indent, items),
        BlockPayload::Custom { entries, .. } => write_custom_entries(output, indent, entries),
        BlockPayload::Heading {
            continuous,
            level,
            numbered,
            text,
        } => write_heading_block(output, indent, *level, text, *numbered, *continuous),
        BlockPayload::Properties { entries } => write_property_entries(output, indent, entries),
        BlockPayload::Query(query) => write_query_block(output, indent, query),
        BlockPayload::Text { body } => {
            write_single_directive(output, indent, "body", body);
        }
    }
}

/// Writes all checklist item directives.
fn write_checklist_items(output: &mut String, indent: &str, items: &[ChecklistItem]) {
    for item in items {
        output.push_str(indent);
        output.push_str(if item.done {
            "item true "
        } else {
            "item false "
        });
        write_quoted(output, &item.text);
        output.push('\n');
    }
}

/// Writes all custom block directives losslessly.
fn write_custom_entries(output: &mut String, indent: &str, entries: &[CustomBlockEntry]) {
    for entry in entries {
        write_custom_entry(output, indent, entry);
    }
}

/// Writes one custom block directive line.
fn write_custom_entry(output: &mut String, indent: &str, entry: &CustomBlockEntry) {
    output.push_str(indent);
    output.push_str(&entry.keyword);
    for argument in &entry.arguments {
        output.push(' ');
        write_quoted(output, argument);
    }
    output.push('\n');
}

/// Writes canonical directives of a `heading` building block.
fn write_heading_block(
    output: &mut String,
    indent: &str,
    level: u8,
    text: &str,
    numbered: bool,
    continuous: bool,
) {
    let _ = writeln!(output, "{indent}level {level}");
    write_single_directive(output, indent, "text", text);
    if numbered {
        output.push_str(indent);
        output.push_str("numbered true\n");
    }
    if numbered || !continuous {
        output.push_str(indent);
        output.push_str(if continuous {
            "continuous true\n"
        } else {
            "continuous false\n"
        });
    }
}

/// Writes all property key-value directives.
fn write_property_entries(output: &mut String, indent: &str, entries: &[PropertyEntry]) {
    for entry in entries {
        write_single_directive(output, indent, &entry.key, &entry.value);
    }
}

/// Writes all active directives of a `query` building block.
fn write_query_block(output: &mut String, indent: &str, query: &QueryBlock) {
    if !query.heading.is_empty() {
        write_single_directive(output, indent, "heading", &query.heading);
    }
    if let Some(kind) = query.filter_kind {
        write_single_directive(output, indent, "filter_kind", kind.as_str());
    }
    if let Some(template_id) = &query.filter_template {
        write_single_directive(output, indent, "filter_template", template_id);
    }
    if let Some(tag) = &query.filter_tag {
        write_single_directive(output, indent, "filter_tag", tag);
    }
    if let (Some(property_key), Some(property_value)) =
        (&query.filter_property_key, &query.filter_property_value)
    {
        output.push_str(indent);
        output.push_str("filter_property ");
        write_quoted(output, property_key);
        output.push(' ');
        write_quoted(output, property_value);
        output.push('\n');
    }
    let _ = writeln!(output, "{indent}limit {}", query.limit);
}

/// Writes a quoted `.nom` string literal with deterministic escaping.
fn write_quoted(output: &mut String, raw_value: &str) {
    output.push('"');
    for character in raw_value.chars() {
        match character {
            '\\' => output.push_str("\\\\"),
            '"' => output.push_str("\\\""),
            '\n' => output.push_str("\\n"),
            '\r' => output.push_str("\\r"),
            '\t' => output.push_str("\\t"),
            other => output.push(other),
        }
    }
    output.push('"');
}

/// Writes a single-argument quoted directive terminated by a line break.
fn write_single_directive(output: &mut String, indent: &str, keyword: &str, value: &str) {
    output.push_str(indent);
    output.push_str(keyword);
    output.push(' ');
    write_quoted(output, value);
    output.push('\n');
}

/// Writes a multi-argument `tags` directive.
fn write_tags_directive(output: &mut String, indent: &str, tags: &[String]) {
    output.push_str(indent);
    output.push_str("tags");
    for tag in tags {
        output.push(' ');
        write_quoted(output, tag);
    }
    output.push('\n');
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::model::{
        BlockPayload, CalloutTone, ChecklistItem, CustomBlockEntry, DocumentKind, NomBlock,
        PropertyEntry, QueryBlock,
    };
    use crate::nom_parser::parse_nom_document;

    #[test]
    fn serializer_round_trips_all_block_types_and_escaped_delimiters() {
        let original = NomDocument {
            blocks: vec![
                NomBlock {
                    id: "blk-props".into(),
                    payload: BlockPayload::Properties {
                        entries: vec![
                            PropertyEntry {
                                key: "status".into(),
                                value: "open".into(),
                            },
                            PropertyEntry {
                                key: "quote".into(),
                                value: "A \"quoted\" } ; # \\ value\nline 2".into(),
                            },
                        ],
                    },
                },
                NomBlock {
                    id: "blk-text".into(),
                    payload: BlockPayload::Text {
                        body: "Hello **world** with [[doc-other|Other]].".into(),
                    },
                },
                NomBlock {
                    id: "blk-check".into(),
                    payload: BlockPayload::Checklist {
                        items: vec![
                            ChecklistItem {
                                done: true,
                                text: "First".into(),
                            },
                            ChecklistItem {
                                done: false,
                                text: "Second [[doc-other]]".into(),
                            },
                        ],
                    },
                },
                NomBlock {
                    id: "blk-callout".into(),
                    payload: BlockPayload::Callout {
                        body: "Body\twith tab".into(),
                        heading: "Notice".into(),
                        tone: CalloutTone::Note,
                    },
                },
                NomBlock {
                    id: "blk-query".into(),
                    payload: BlockPayload::Query(QueryBlock {
                        filter_kind: Some(DocumentKind::Note),
                        filter_property_key: Some("status".into()),
                        filter_property_value: Some("open".into()),
                        filter_tag: Some("task".into()),
                        filter_template: Some("tpl-task".into()),
                        heading: "Open tasks".into(),
                        limit: 15,
                    }),
                },
                NomBlock {
                    id: "blk-custom".into(),
                    payload: BlockPayload::Custom {
                        block_type: "kanban".into(),
                        entries: vec![CustomBlockEntry {
                            arguments: vec!["Todo".into(), "Doing".into()],
                            keyword: "columns".into(),
                        }],
                    },
                },
            ],
            id: "doc-roundtrip".into(),
            kind: DocumentKind::Note,
            tags: vec!["alpha".into(), "beta".into()],
            template_id: Some("tpl-note".into()),
        };

        let serialized = serialize_nom_document(&original).expect("valid document must serialize");
        assert!(serialized.ends_with('\n'));
        assert!(!serialized.contains('\r'));
        assert!(
            !serialized.contains(";\n"),
            "canonical .nom output must not terminate statements with semicolons"
        );
        assert!(
            !serialized.contains("\n    title "),
            "canonical .nom output must omit document-level title directive"
        );
        assert!(serialized.contains("    kind \"note\"\n"));
        assert!(serialized.contains("        limit 15\n"));

        let reparsed = parse_nom_document(&serialized).expect("canonical output must parse");
        assert_eq!(reparsed, original);

        let serialized_again =
            serialize_nom_document(&reparsed).expect("second serialization must succeed");
        assert_eq!(serialized_again, serialized);
    }

    #[test]
    fn serializer_drops_legacy_title_directive_on_reserialize() {
        let legacy_source =
            "document \"doc-legacy\" {\n    kind \"note\"\n    title \"Old Inline Title\"\n}\n";
        let legacy_parsed = parse_nom_document(legacy_source).expect("legacy .nom must parse");
        let legacy_serialized =
            serialize_nom_document(&legacy_parsed).expect("legacy document must serialize");
        assert!(
            !legacy_serialized.contains("title"),
            "re-serializing legacy document must drop title directive: {legacy_serialized}"
        );
    }

    #[test]
    fn serializer_rejects_invalid_document_before_writing() {
        let invalid = NomDocument {
            blocks: Vec::new(),
            id: "BAD ID".into(),
            kind: DocumentKind::Note,
            tags: Vec::new(),
            template_id: None,
        };

        assert!(matches!(
            serialize_nom_document(&invalid),
            Err(CoreError::InvalidIdentifier)
        ));
    }

    #[test]
    fn serializer_round_trips_heading_blocks_across_all_numbering_modes() {
        let document = NomDocument {
            blocks: vec![
                NomBlock {
                    id: "blk-default".into(),
                    payload: BlockPayload::Heading {
                        continuous: true,
                        level: 2,
                        numbered: false,
                        text: "Unnumbered default".into(),
                    },
                },
                NomBlock {
                    id: "blk-reset-unnumbered".into(),
                    payload: BlockPayload::Heading {
                        continuous: false,
                        level: 3,
                        numbered: false,
                        text: "Unnumbered non-continuous".into(),
                    },
                },
                NomBlock {
                    id: "blk-numbered-cont".into(),
                    payload: BlockPayload::Heading {
                        continuous: true,
                        level: 1,
                        numbered: true,
                        text: "Numbered \"quoted\" } # \\ [[doc-ref]]".into(),
                    },
                },
                NomBlock {
                    id: "blk-numbered-reset".into(),
                    payload: BlockPayload::Heading {
                        continuous: false,
                        level: 2,
                        numbered: true,
                        text: "Numbered restart".into(),
                    },
                },
            ],
            id: "doc-headings".into(),
            kind: DocumentKind::Note,
            tags: Vec::new(),
            template_id: None,
        };

        let serialized =
            serialize_nom_document(&document).expect("valid heading document must serialize");
        let expected_default = "    block \"blk-default\" heading {\n        level 2\n        text \"Unnumbered default\"\n    }\n";
        assert!(
            serialized.contains(expected_default),
            "default unnumbered continuous heading must omit numbered and continuous:\n{serialized}"
        );

        let expected_reset_unnumbered = "    block \"blk-reset-unnumbered\" heading {\n        level 3\n        text \"Unnumbered non-continuous\"\n        continuous false\n    }\n";
        assert!(
            serialized.contains(expected_reset_unnumbered),
            "unnumbered continuous=false heading must emit continuous false:\n{serialized}"
        );

        let expected_numbered_cont = "    block \"blk-numbered-cont\" heading {\n        level 1\n        text \"Numbered \\\"quoted\\\" } # \\\\ [[doc-ref]]\"\n        numbered true\n        continuous true\n    }\n";
        assert!(
            serialized.contains(expected_numbered_cont),
            "numbered continuous=true heading must emit numbered true and continuous true:\n{serialized}"
        );

        let expected_numbered_reset = "    block \"blk-numbered-reset\" heading {\n        level 2\n        text \"Numbered restart\"\n        numbered true\n        continuous false\n    }\n";
        assert!(
            serialized.contains(expected_numbered_reset),
            "numbered continuous=false heading must emit numbered true and continuous false:\n{serialized}"
        );

        let reparsed = parse_nom_document(&serialized).expect("canonical heading .nom must parse");
        assert_eq!(reparsed, document);

        for invalid_level in [0_u8, 7] {
            let invalid = NomDocument {
                blocks: vec![NomBlock {
                    id: "blk-bad".into(),
                    payload: BlockPayload::Heading {
                        continuous: true,
                        level: invalid_level,
                        numbered: false,
                        text: "Bad".into(),
                    },
                }],
                id: "doc-bad".into(),
                kind: DocumentKind::Note,
                tags: Vec::new(),
                template_id: None,
            };
            assert!(
                matches!(
                    serialize_nom_document(&invalid),
                    Err(CoreError::NomInvalidHeadingLevel { .. })
                ),
                "invalid heading level {invalid_level} must be rejected before writing"
            );
        }
    }

    #[test]
    fn formatter_indents_configurable_widths_and_preserves_comments_and_quoted_delimiters() {
        let messy_inline = "document \"doc-fmt\" {\r\nkind   \"note\"\r\ntags  \"a\"   \"b\"\r\nblock \"blk-1\" text { body \"Keep {braces} # hash \\\"quote\\\"  spaces\" }\r\n}\r\n";
        let formatted_two = format_nom_source(messy_inline, 2).expect("valid .nom must format");
        assert_eq!(
            formatted_two,
            "document \"doc-fmt\" {\n  kind \"note\"\n  tags \"a\" \"b\"\n\n  block \"blk-1\" text {\n    body \"Keep {braces} # hash \\\"quote\\\"  spaces\"\n  }\n}\n"
        );

        let commented = "\n# Top comment\ndocument \"doc-fmt\" {\n\n  kind   \"note\"  # trailing\n\n\n  # Block comment\n  # Second line\n  block \"blk-1\" text { body \"Hello # inside\" }\n\n}\n";
        let formatted_four = format_nom_source(commented, 4).expect("commented .nom must format");
        assert_eq!(
            formatted_four,
            "# Top comment\ndocument \"doc-fmt\" {\n    kind \"note\" # trailing\n\n    # Block comment\n    # Second line\n    block \"blk-1\" text {\n        body \"Hello # inside\"\n    }\n}\n"
        );

        // Zero width falls back to default 4 spaces; widths above 8 clamp to 8.
        let zero_formatted = format_nom_source(messy_inline, 0).expect("width 0 defaults to 4");
        assert!(zero_formatted.contains("    kind \"note\"\n"));
        let clamped_formatted = format_nom_source(messy_inline, 32).expect("width 32 clamps to 8");
        assert!(clamped_formatted.contains("        kind \"note\"\n"));

        // Invalid syntax is rejected cleanly without panicking.
        assert!(format_nom_source("document \"doc-bad\" {\n    BROKEN\n}\n", 4).is_err());
    }
}
