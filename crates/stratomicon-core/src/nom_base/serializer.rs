// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Byte-exact canonical `NOM Base 1.0.0` serializer (`NOM-SER-001`, `NOM-SER-002`).

use std::collections::BTreeSet;
use std::fmt::Write as _;

use stratomicon_library::{is_valid_block_id, is_valid_directive_name, is_valid_entity_id};

use crate::nom_base::model::{
    is_forbidden_nom_scalar, is_valid_bare_word, ArgumentToken, BlockMember, BlockNode,
    DeletedBlockRecord, EntityNode, FieldNode, FileNode, NomBaseError, NomBaseErrorCode,
    MAX_ARGS_PER_STMT, MAX_BLOCKS_PER_FILE, MAX_DELETED_RECORDS, MAX_FILE_BYTES,
    MAX_IDENTIFIER_LENGTH, MAX_NESTING_DEPTH, MAX_STMTS_PER_BLOCK, MAX_TOKEN_BYTES,
    NOM_BASE_VERSION,
};

/// Validates a complete [`FileNode`] against all Layer 1 rules and emits canonical `NOM 1.0.0` UTF-8.
///
/// # Errors
///
/// Returns [`NomBaseError`] at `(1, 1)` on any structural, lexical, identifier, or bound violation.
pub(crate) fn serialize_nom_base(file: &FileNode) -> Result<String, NomBaseError> {
    if file.nom_version != NOM_BASE_VERSION {
        return Err(NomBaseError::at_origin(
            NomBaseErrorCode::UnsupportedVersion,
        ));
    }
    validate_entity(&file.entity, &file.deleted)?;

    let mut output = String::with_capacity(512);
    output.push_str("NOM 1.0.0\n\n");
    write_entity(&file.entity, &mut output)?;

    if !file.deleted.is_empty() {
        let mut sorted: Vec<&DeletedBlockRecord> = file.deleted.iter().collect();
        sorted.sort_by(|left, right| left.block_id.as_bytes().cmp(right.block_id.as_bytes()));
        write_deleted_block(&sorted, &mut output)?;
    }

    if output.len() > MAX_FILE_BYTES {
        return Err(NomBaseError::at_origin(NomBaseErrorCode::LimitExceeded));
    }
    Ok(output)
}

/// Validates Entity invariants, block counts, uniqueness scopes, and `deleted` disjointness.
fn validate_entity(
    entity: &EntityNode,
    deleted: &[DeletedBlockRecord],
) -> Result<(), NomBaseError> {
    validate_directive_name(&entity.directive)?;
    if entity.directive == "deleted" {
        return Err(NomBaseError::at_origin(NomBaseErrorCode::InvalidStructure));
    }
    if !is_valid_entity_id(&entity.id) {
        return Err(NomBaseError::at_origin(NomBaseErrorCode::InvalidIdentifier));
    }
    if entity.fields.len() + entity.blocks.len() > MAX_STMTS_PER_BLOCK {
        return Err(NomBaseError::at_origin(NomBaseErrorCode::LimitExceeded));
    }
    for field in &entity.fields {
        validate_field(field)?;
    }

    let mut total_blocks: usize = 0;
    let mut top_ids = BTreeSet::new();
    for block in &entity.blocks {
        validate_block_id(&block.id)?;
        if !top_ids.insert(block.id.as_str()) {
            return Err(NomBaseError::at_origin(
                NomBaseErrorCode::DuplicateIdentifier,
            ));
        }
        if block.modified.is_none() {
            return Err(NomBaseError::at_origin(
                NomBaseErrorCode::InvalidBlockHeader,
            ));
        }
        validate_block_tree(block, 2, &mut total_blocks)?;
    }

    validate_deleted_records(deleted, &top_ids)
}

/// Validates a Top-Level Block (`body_depth == 2`) or Nested Sub-Block (`body_depth` `3..=8`).
fn validate_block_tree(
    block: &BlockNode,
    body_depth: usize,
    total_blocks: &mut usize,
) -> Result<(), NomBaseError> {
    if body_depth > MAX_NESTING_DEPTH || *total_blocks >= MAX_BLOCKS_PER_FILE {
        return Err(NomBaseError::at_origin(NomBaseErrorCode::LimitExceeded));
    }
    *total_blocks += 1;

    validate_directive_name(&block.directive)?;
    validate_block_id(&block.id)?;
    let expected_modified = body_depth == 2;
    if block.modified.is_some() != expected_modified {
        return Err(NomBaseError::at_origin(
            NomBaseErrorCode::InvalidBlockHeader,
        ));
    }
    if block.children.len() > MAX_STMTS_PER_BLOCK {
        return Err(NomBaseError::at_origin(NomBaseErrorCode::LimitExceeded));
    }

    let mut child_ids = BTreeSet::new();
    for member in &block.children {
        match member {
            BlockMember::Field(field) => validate_field(field)?,
            BlockMember::SubBlock(sub_block) => {
                validate_block_id(&sub_block.id)?;
                if !child_ids.insert(sub_block.id.as_str()) {
                    return Err(NomBaseError::at_origin(
                        NomBaseErrorCode::DuplicateIdentifier,
                    ));
                }
                validate_block_tree(sub_block, body_depth + 1, total_blocks)?;
            }
        }
    }
    Ok(())
}

/// Validates `deleted` count, `<block_id>` syntax, internal uniqueness, and disjointness from live blocks.
fn validate_deleted_records(
    deleted: &[DeletedBlockRecord],
    live_top_ids: &BTreeSet<&str>,
) -> Result<(), NomBaseError> {
    if deleted.len() > MAX_DELETED_RECORDS {
        return Err(NomBaseError::at_origin(NomBaseErrorCode::LimitExceeded));
    }
    let mut seen = BTreeSet::new();
    for record in deleted {
        validate_block_id(&record.block_id)?;
        if live_top_ids.contains(record.block_id.as_str()) || !seen.insert(record.block_id.as_str())
        {
            return Err(NomBaseError::at_origin(
                NomBaseErrorCode::DuplicateIdentifier,
            ));
        }
    }
    Ok(())
}

/// Validates a Field directive name and its non-empty argument tokens.
fn validate_field(field: &FieldNode) -> Result<(), NomBaseError> {
    validate_directive_name(&field.name)?;
    if field.arguments.is_empty() {
        return Err(NomBaseError::at_origin(
            NomBaseErrorCode::MissingDirectiveArgument,
        ));
    }
    if field.arguments.len() > MAX_ARGS_PER_STMT {
        return Err(NomBaseError::at_origin(NomBaseErrorCode::LimitExceeded));
    }
    for argument in &field.arguments {
        validate_argument(argument)?;
    }
    Ok(())
}

/// Validates one lexical argument token against `NOM-LEX-001`, `NOM-LEX-003`, and `MAX_TOKEN_BYTES`.
fn validate_argument(argument: &ArgumentToken) -> Result<(), NomBaseError> {
    match argument {
        ArgumentToken::BareWord(raw) => {
            if raw.len() > MAX_TOKEN_BYTES {
                return Err(NomBaseError::at_origin(NomBaseErrorCode::LimitExceeded));
            }
            if !is_valid_bare_word(raw) {
                return Err(NomBaseError::at_origin(NomBaseErrorCode::UnexpectedToken));
            }
            Ok(())
        }
        ArgumentToken::QuotedString(text) => {
            let mut raw_token_bytes: usize = 2;
            for scalar in text.chars() {
                if !matches!(scalar, '\n' | '\r' | '\t') && is_forbidden_nom_scalar(scalar) {
                    return Err(NomBaseError::at_origin(NomBaseErrorCode::UnexpectedToken));
                }
                let escaped_len = match scalar {
                    '"' | '\\' | '\n' | '\r' | '\t' => 2,
                    other => other.len_utf8(),
                };
                raw_token_bytes = raw_token_bytes.saturating_add(escaped_len);
                if raw_token_bytes > MAX_TOKEN_BYTES {
                    return Err(NomBaseError::at_origin(NomBaseErrorCode::LimitExceeded));
                }
            }
            Ok(())
        }
    }
}

/// Validates `<directive_name>` length (`LimitExceeded`) and character set (`InvalidDirectiveName`).
fn validate_directive_name(name: &str) -> Result<(), NomBaseError> {
    if name.len() > MAX_IDENTIFIER_LENGTH {
        return Err(NomBaseError::at_origin(NomBaseErrorCode::LimitExceeded));
    }
    if !is_valid_directive_name(name) {
        return Err(NomBaseError::at_origin(
            NomBaseErrorCode::InvalidDirectiveName,
        ));
    }
    Ok(())
}

/// Validates `<block_id>` length (`LimitExceeded`) and safe-ASCII charset (`InvalidIdentifier`).
fn validate_block_id(block_id: &str) -> Result<(), NomBaseError> {
    if block_id.len() > MAX_IDENTIFIER_LENGTH {
        return Err(NomBaseError::at_origin(NomBaseErrorCode::LimitExceeded));
    }
    if !is_valid_block_id(block_id) {
        return Err(NomBaseError::at_origin(NomBaseErrorCode::InvalidIdentifier));
    }
    Ok(())
}

/// Emits the root Entity block following `NOM-SER-002`.
fn write_entity(entity: &EntityNode, output: &mut String) -> Result<(), NomBaseError> {
    let _ = writeln!(
        output,
        "{} {} {} {{",
        entity.directive, entity.id, entity.modified
    );
    let mut emitted_previous = false;
    for field in &entity.fields {
        write_field(field, 1, output)?;
        emitted_previous = true;
    }
    for block in &entity.blocks {
        if emitted_previous {
            output.push('\n');
        }
        write_block(block, 1, output)?;
        emitted_previous = true;
    }
    output.push_str("}\n");
    check_output_limit(output)
}

/// Emits a Top-Level Block (`header_depth == 1`) or Nested Sub-Block (`header_depth` `2..=7`).
fn write_block(
    block: &BlockNode,
    header_depth: usize,
    output: &mut String,
) -> Result<(), NomBaseError> {
    push_indent(header_depth, output);
    if let Some(modified) = block.modified {
        let _ = writeln!(output, "{} {} {} {{", block.directive, block.id, modified);
    } else {
        let _ = writeln!(output, "{} {} {{", block.directive, block.id);
    }

    for member in &block.children {
        match member {
            BlockMember::Field(field) => write_field(field, header_depth + 1, output)?,
            BlockMember::SubBlock(sub_block) => {
                write_block(sub_block, header_depth + 1, output)?;
            }
        }
    }

    push_indent(header_depth, output);
    output.push_str("}\n");
    check_output_limit(output)
}

/// Emits one canonical Field statement at `depth`.
fn write_field(field: &FieldNode, depth: usize, output: &mut String) -> Result<(), NomBaseError> {
    push_indent(depth, output);
    output.push_str(&field.name);
    for argument in &field.arguments {
        output.push(' ');
        write_argument(argument, output);
    }
    output.push('\n');
    check_output_limit(output)
}

/// Emits a single `BareWord` or escaped `QuotedString` token (`NOM-SER-002`).
fn write_argument(argument: &ArgumentToken, output: &mut String) {
    match argument {
        ArgumentToken::BareWord(raw) => output.push_str(raw),
        ArgumentToken::QuotedString(text) => {
            output.push('"');
            for scalar in text.chars() {
                match scalar {
                    '"' => output.push_str("\\\""),
                    '\\' => output.push_str("\\\\"),
                    '\n' => output.push_str("\\n"),
                    '\r' => output.push_str("\\r"),
                    '\t' => output.push_str("\\t"),
                    other => output.push(other),
                }
            }
            output.push('"');
        }
    }
}

/// Emits the non-empty trailing `deleted` block sorted by ascending `<block_id>`.
fn write_deleted_block(
    sorted_records: &[&DeletedBlockRecord],
    output: &mut String,
) -> Result<(), NomBaseError> {
    output.push_str("\ndeleted {\n");
    for record in sorted_records {
        let _ = writeln!(
            output,
            "    block {} {}",
            record.block_id, record.deleted_at
        );
    }
    output.push_str("}\n");
    check_output_limit(output)
}

/// Appends `4 * depth` ASCII spaces for canonical indentation (`NOM-SER-002`).
fn push_indent(depth: usize, output: &mut String) {
    for _ in 0..depth {
        output.push_str("    ");
    }
}

/// Fails immediately if serialized output exceeds `MAX_FILE_BYTES`.
fn check_output_limit(output: &str) -> Result<(), NomBaseError> {
    if output.len() > MAX_FILE_BYTES {
        return Err(NomBaseError::at_origin(NomBaseErrorCode::LimitExceeded));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use stratomicon_library::NomUtcTimestamp;

    use super::*;
    use crate::nom_base::parser::parse_nom_base_str;

    #[test]
    fn serializer_validates_in_memory_models_and_omits_empty_deleted() {
        let timestamp = NomUtcTimestamp::parse_strict("2026-12-05T12:00:00Z").expect("valid ts");
        let file = FileNode {
            deleted: Vec::new(),
            entity: EntityNode {
                blocks: Vec::new(),
                directive: "config".to_owned(),
                fields: vec![FieldNode {
                    argument_spans: Vec::new(),
                    arguments: vec![ArgumentToken::BareWord("0.8.0".to_owned())],
                    name: "config_spec".to_owned(),
                    span: None,
                }],
                id: "4kM9pQr2Tx".to_owned(),
                modified: timestamp,
                span: None,
            },
            nom_version: NOM_BASE_VERSION.to_owned(),
        };

        let rendered = serialize_nom_base(&file).expect("valid serialize");
        assert_eq!(
            rendered,
            "NOM 1.0.0\n\nconfig 4kM9pQr2Tx 2026-12-05T12:00:00Z {\n    config_spec 0.8.0\n}\n"
        );
        assert_eq!(parse_nom_base_str(&rendered).expect("reparse"), file);

        let mut bad_nested_ts = file.clone();
        bad_nested_ts.entity.blocks.push(BlockNode {
            children: vec![BlockMember::SubBlock(BlockNode {
                children: Vec::new(),
                directive: "sub".to_owned(),
                id: "s1".to_owned(),
                modified: Some(timestamp),
                span: None,
            })],
            directive: "app".to_owned(),
            id: "3xN9rT".to_owned(),
            modified: Some(timestamp),
            span: None,
        });
        assert_eq!(
            serialize_nom_base(&bad_nested_ts)
                .expect_err("sub-block timestamp forbidden")
                .code,
            NomBaseErrorCode::InvalidBlockHeader
        );

        let mut bad_escape_overflow = file;
        bad_escape_overflow.entity.fields[0].arguments[0] =
            ArgumentToken::QuotedString("\"".repeat(MAX_TOKEN_BYTES / 2));
        assert_eq!(
            serialize_nom_base(&bad_escape_overflow)
                .expect_err("escaped token exceeds MAX_TOKEN_BYTES")
                .code,
            NomBaseErrorCode::LimitExceeded
        );
    }
}
