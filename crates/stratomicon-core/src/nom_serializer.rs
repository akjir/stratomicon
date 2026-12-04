// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Canonical deterministic `.nom` serializer.

use std::fmt::Write;

use crate::error::CoreError;
use crate::model::{
    BlockPayload, ChecklistItem, CustomBlockEntry, NomBlock, NomDocument, PropertyEntry, QueryBlock,
};

/// Serializes a validated [`NomDocument`] into canonical plain-text `.nom` format.
///
/// # Errors
///
/// Returns [`CoreError`] when the document fails structural or identifier validation.
pub fn serialize_nom_document(document: &NomDocument) -> Result<String, CoreError> {
    document.validate()?;

    let mut output = String::with_capacity(256 + document.blocks.len() * 128);
    output.push_str("document ");
    write_quoted(&mut output, &document.id);
    output.push_str(" {\n");

    write_single_directive(&mut output, "    ", "kind", document.kind.as_str());
    if let Some(template_id) = &document.template_id {
        write_single_directive(&mut output, "    ", "template", template_id);
    }
    if !document.tags.is_empty() {
        write_tags_directive(&mut output, &document.tags);
    }

    for block in &document.blocks {
        output.push('\n');
        write_block(&mut output, block);
    }

    output.push_str("}\n");
    Ok(output)
}

/// Writes one building block in canonical `.nom` syntax.
fn write_block(output: &mut String, block: &NomBlock) {
    output.push_str("    block ");
    write_quoted(output, &block.id);
    output.push(' ');
    output.push_str(block.payload.type_name());
    output.push_str(" {\n");
    write_block_payload(output, &block.payload);
    output.push_str("    }\n");
}

/// Dispatches canonical serialization of a block payload's body statements.
fn write_block_payload(output: &mut String, payload: &BlockPayload) {
    match payload {
        BlockPayload::Callout {
            body,
            heading,
            tone,
        } => {
            write_single_directive(output, "        ", "tone", tone.as_str());
            write_single_directive(output, "        ", "heading", heading);
            write_single_directive(output, "        ", "body", body);
        }
        BlockPayload::Checklist { items } => write_checklist_items(output, items),
        BlockPayload::Custom { entries, .. } => write_custom_entries(output, entries),
        BlockPayload::Heading {
            continuous,
            level,
            numbered,
            text,
        } => write_heading_block(output, *level, text, *numbered, *continuous),
        BlockPayload::Properties { entries } => write_property_entries(output, entries),
        BlockPayload::Query(query) => write_query_block(output, query),
        BlockPayload::Text { body } => {
            write_single_directive(output, "        ", "body", body);
        }
    }
}

/// Writes all checklist item directives.
fn write_checklist_items(output: &mut String, items: &[ChecklistItem]) {
    for item in items {
        output.push_str("        item ");
        output.push_str(if item.done { "true " } else { "false " });
        write_quoted(output, &item.text);
        output.push('\n');
    }
}

/// Writes all custom block directives losslessly.
fn write_custom_entries(output: &mut String, entries: &[CustomBlockEntry]) {
    for entry in entries {
        write_custom_entry(output, entry);
    }
}

/// Writes one custom block directive line.
fn write_custom_entry(output: &mut String, entry: &CustomBlockEntry) {
    output.push_str("        ");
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
    level: u8,
    text: &str,
    numbered: bool,
    continuous: bool,
) {
    let _ = writeln!(output, "        level {level}");
    write_single_directive(output, "        ", "text", text);
    if numbered {
        output.push_str("        numbered true\n");
    }
    if numbered || !continuous {
        output.push_str(if continuous {
            "        continuous true\n"
        } else {
            "        continuous false\n"
        });
    }
}

/// Writes all property key-value directives.
fn write_property_entries(output: &mut String, entries: &[PropertyEntry]) {
    for entry in entries {
        write_single_directive(output, "        ", &entry.key, &entry.value);
    }
}

/// Writes all active directives of a `query` building block.
fn write_query_block(output: &mut String, query: &QueryBlock) {
    if !query.heading.is_empty() {
        write_single_directive(output, "        ", "heading", &query.heading);
    }
    if let Some(kind) = query.filter_kind {
        write_single_directive(output, "        ", "filter_kind", kind.as_str());
    }
    if let Some(template_id) = &query.filter_template {
        write_single_directive(output, "        ", "filter_template", template_id);
    }
    if let Some(tag) = &query.filter_tag {
        write_single_directive(output, "        ", "filter_tag", tag);
    }
    if let (Some(property_key), Some(property_value)) =
        (&query.filter_property_key, &query.filter_property_value)
    {
        output.push_str("        filter_property ");
        write_quoted(output, property_key);
        output.push(' ');
        write_quoted(output, property_value);
        output.push('\n');
    }
    let _ = writeln!(output, "        limit {}", query.limit);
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
fn write_tags_directive(output: &mut String, tags: &[String]) {
    output.push_str("    tags");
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
}
