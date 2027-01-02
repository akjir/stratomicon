// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Byte-exact canonical `NOM Base 1.0.0` serializer (`NOM-SER-001`, `NOM-SER-002`).

use std::collections::{BTreeMap, BTreeSet};

use crate::nom_base::model::{
    self, ArgumentToken, BlockMember, BlockNode, DeletedBlockRecord, EntityNode, FieldNode,
    FileNode, NomBaseError, NomBaseErrorCode, MAX_ARGS_PER_STMT, MAX_BLOCKS_PER_FILE,
    MAX_DELETED_RECORDS, MAX_FILE_BYTES, MAX_HEADER_ATTRS, MAX_HEADER_ATTR_VALUE_LENGTH,
    MAX_IDENTIFIER_LENGTH, MAX_NESTING_DEPTH, MAX_STMTS_PER_BLOCK, MAX_TOKEN_BYTES,
    NOM_BASE_VERSION,
};
use crate::nom_id;
use crate::time::{NomUtcTimestamp, NOM_UTC_TIMESTAMP_LEN};

/// Canonical indentation width in ASCII spaces per `NOM-SER-002`.
const CANONICAL_INDENT_WIDTH: usize = 4;

/// Static header emitted before trailing tombstone records.
const DELETED_BLOCK_HEADER: &str = "\ndeleted {\n";

/// Static 64-space ASCII slice covering `MAX_NESTING_DEPTH * MAX_INDENT_WIDTH` (`8 * 8`).
const INDENT_SPACES: &str = "                                                                ";

/// Maximum permitted indentation width in ASCII spaces for [`serialize_nom_base_with_indent`].
const MAX_INDENT_WIDTH: usize = 8;

/// Minimum permitted indentation width in ASCII spaces for [`serialize_nom_base_with_indent`].
const MIN_INDENT_WIDTH: usize = 1;

/// Static `NOM Base 1.0.0` version header prefix.
const NOM_FILE_HEADER: &str = "NOM 1.0.0\n\n";

/// Maximum sibling ID count checked linearly on the stack before spilling to a [`BTreeSet`].
const SMALL_SIBLING_LINEAR_LIMIT: usize = 8;

/// Stack-backed sibling ID uniqueness set that avoids heap allocations up to
/// [`SMALL_SIBLING_LINEAR_LIMIT`] entries and spills lazily to a [`BTreeSet`] beyond that bound.
enum SmallIdSet<'a> {
    /// Heap-backed ordered set used once sibling count exceeds [`SMALL_SIBLING_LINEAR_LIMIT`].
    Spilled(BTreeSet<&'a str>),
    /// Stack-backed linear set storing up to [`SMALL_SIBLING_LINEAR_LIMIT`] borrowed IDs.
    Stack {
        items: [&'a str; SMALL_SIBLING_LINEAR_LIMIT],
        len: usize,
    },
}

impl<'a> SmallIdSet<'a> {
    /// Creates an empty stack-backed set without allocating.
    const fn new() -> Self {
        Self::Stack {
            items: [""; SMALL_SIBLING_LINEAR_LIMIT],
            len: 0,
        }
    }

    /// Returns true when `id` is already present in this set.
    fn contains(&self, id: &str) -> bool {
        match self {
            Self::Spilled(set) => set.contains(id),
            Self::Stack { items, len } => items.get(..*len).is_some_and(|used| used.contains(&id)),
        }
    }

    /// Inserts `id`, returning `false` when it was already present.
    fn insert(&mut self, id: &'a str) -> bool {
        match self {
            Self::Spilled(set) => set.insert(id),
            Self::Stack { items, len } => {
                if items.get(..*len).is_some_and(|used| used.contains(&id)) {
                    return false;
                }
                if let Some(slot) = items.get_mut(*len) {
                    *slot = id;
                    *len += 1;
                    return true;
                }
                let mut spilled = BTreeSet::new();
                for &existing in items.iter().take(*len) {
                    spilled.insert(existing);
                }
                spilled.insert(id);
                *self = Self::Spilled(spilled);
                true
            }
        }
    }
}

/// Emits the `NOM Base 1.0.0` (`NOM-SER-002`) canonical 4-space formatting of the Entity block
/// alone (`depth == 0` header through `}\n` with `blocks = []`), preserving exact declared Field
/// order and token forms without `MAX_FILE_BYTES`/`MAX_TOKEN_BYTES` truncation (`NOM-SYNC-012`).
#[must_use]
pub fn format_canonical_entity_fields_block(entity: &EntityNode) -> String {
    let mut output = String::with_capacity(estimate_entity_fields_block_bytes(entity));
    output.push_str(&entity.directive);
    output.push(' ');
    output.push_str(&entity.id);
    output.push(' ');
    entity.modified.write_ascii_to(&mut output);
    write_header_attributes(&entity.attributes, &mut output);
    output.push_str(" {\n");
    for field in &entity.fields {
        write_field(field, 1, CANONICAL_INDENT_WIDTH, &mut output);
    }
    output.push_str("}\n");
    output
}

/// Emits the `NOM Base 1.0.0` (`NOM-SER-002`) canonical 4-space formatting of one Top-Level Block
/// alone at `depth == 1` (`4`-space header through `4`-space `}\n`), preserving exact declared
/// child order and token forms without `MAX_FILE_BYTES`/`MAX_TOKEN_BYTES` truncation (`NOM-SYNC-013`).
#[must_use]
pub fn format_canonical_top_level_block(block: &BlockNode) -> String {
    let mut output = String::with_capacity(estimate_block_bytes(block, 1, CANONICAL_INDENT_WIDTH));
    write_block(block, 1, CANONICAL_INDENT_WIDTH, &mut output);
    output
}

/// Validates a complete [`FileNode`] against all Layer 1 rules and emits canonical `NOM 1.0.0` UTF-8
/// using the standard 4-space indentation (`NOM-SER-002`).
///
/// # Errors
///
/// Returns [`NomBaseError`] at `(1, 1)` on any structural, lexical, identifier, or bound violation.
pub fn serialize_nom_base(file: &FileNode) -> Result<String, NomBaseError> {
    serialize_nom_base_with_indent(file, CANONICAL_INDENT_WIDTH)
}

/// Validates a complete [`FileNode`] against all Layer 1 rules and emits `NOM 1.0.0` UTF-8 using
/// `indent_width` ASCII spaces per nesting level (clamped to `1..=8`).
///
/// # Errors
///
/// Returns [`NomBaseError`] at `(1, 1)` on any structural, lexical, identifier, or bound violation.
pub fn serialize_nom_base_with_indent(
    file: &FileNode,
    indent_width: usize,
) -> Result<String, NomBaseError> {
    if file.nom_version != NOM_BASE_VERSION {
        return Err(NomBaseError::at_origin(
            NomBaseErrorCode::UnsupportedVersion,
        ));
    }
    let effective_indent = indent_width.clamp(MIN_INDENT_WIDTH, MAX_INDENT_WIDTH);
    let exact_bytes = validate_entity(&file.entity, &file.deleted, effective_indent)?;
    if exact_bytes > MAX_FILE_BYTES {
        return Err(NomBaseError::at_origin(NomBaseErrorCode::LimitExceeded));
    }

    let mut output = String::with_capacity(exact_bytes);
    output.push_str(NOM_FILE_HEADER);
    write_entity(&file.entity, effective_indent, &mut output);

    if !file.deleted.is_empty() {
        if file.deleted.len() <= 1 || is_deleted_sorted(&file.deleted) {
            write_deleted_block(&file.deleted, effective_indent, &mut output);
        } else {
            let mut sorted: Vec<&DeletedBlockRecord> = file.deleted.iter().collect();
            sorted.sort_unstable_by(|left, right| {
                left.block_id.as_bytes().cmp(right.block_id.as_bytes())
            });
            write_deleted_block(sorted, effective_indent, &mut output);
        }
    }

    debug_assert_eq!(
        output.len(),
        exact_bytes,
        "serialized byte length must match Pass 1 sizing"
    );
    if output.len() > MAX_FILE_BYTES {
        return Err(NomBaseError::at_origin(NomBaseErrorCode::LimitExceeded));
    }
    Ok(output)
}

/// Validates a pre-constructed in-memory [`FileNode`] against all `NOM Base 1.0.0` model and
/// structural `NOM-VAL-002` rules required by `NOM-SYNC-010` Step 1.2 without enforcing final
/// escape-expanded `MAX_TOKEN_BYTES` or serialized `MAX_FILE_BYTES` ceilings (which are enforced
/// in `NOM-SYNC-015` Step 6 by [`serialize_nom_base`]).
///
/// # Errors
///
/// Returns [`NomBaseError`] at `(1, 1)` on any structural, lexical, identifier, timestamp, or bound violation.
pub fn validate_nom_base_in_memory(file: &FileNode) -> Result<(), NomBaseError> {
    if file.nom_version != NOM_BASE_VERSION {
        return Err(NomBaseError::at_origin(
            NomBaseErrorCode::UnsupportedVersion,
        ));
    }
    validate_entity_in_memory(&file.entity, &file.deleted)
}

/// Validates an argument token against `NOM-SYNC-010` Step 1.2 unescaped bounds and lexical rules.
fn validate_argument_in_memory(argument: &ArgumentToken) -> Result<(), NomBaseError> {
    match argument {
        ArgumentToken::BareWord(raw) => {
            if raw.len() > MAX_TOKEN_BYTES {
                return Err(NomBaseError::at_origin(NomBaseErrorCode::LimitExceeded));
            }
            if !model::is_valid_bare_word(raw) {
                return Err(NomBaseError::at_origin(NomBaseErrorCode::UnexpectedToken));
            }
            Ok(())
        }
        ArgumentToken::QuotedString(text) => {
            if text.len().saturating_add(2) > MAX_TOKEN_BYTES {
                return Err(NomBaseError::at_origin(NomBaseErrorCode::LimitExceeded));
            }
            for scalar in text.chars() {
                if !matches!(scalar, '\n' | '\r' | '\t') && model::is_forbidden_nom_scalar(scalar) {
                    return Err(NomBaseError::at_origin(NomBaseErrorCode::UnexpectedToken));
                }
            }
            Ok(())
        }
    }
}

/// Validates a block tree in memory against `NOM-SYNC-010` Step 1.2 without escape-expanded sizing.
fn validate_block_tree_in_memory(
    block: &BlockNode,
    body_depth: usize,
    total_blocks: &mut usize,
) -> Result<(), NomBaseError> {
    if body_depth > MAX_NESTING_DEPTH || *total_blocks >= MAX_BLOCKS_PER_FILE {
        return Err(NomBaseError::at_origin(NomBaseErrorCode::LimitExceeded));
    }
    *total_blocks += 1;

    validate_directive_name(&block.directive)?;
    let expected_modified = body_depth == 2;
    if block.modified.is_some() != expected_modified {
        return Err(NomBaseError::at_origin(
            NomBaseErrorCode::InvalidBlockHeader,
        ));
    }
    if let Some(modified) = block.modified {
        validate_timestamp(modified)?;
    }
    let _ = validate_header_attributes(&block.attributes, expected_modified)?;
    if block.children.len() > MAX_STMTS_PER_BLOCK {
        return Err(NomBaseError::at_origin(NomBaseErrorCode::LimitExceeded));
    }

    let mut child_ids = SmallIdSet::new();
    for member in &block.children {
        match member {
            BlockMember::Field(field) => validate_field_in_memory(field)?,
            BlockMember::SubBlock(sub_block) => {
                validate_block_id(&sub_block.id)?;
                if !child_ids.insert(sub_block.id.as_str()) {
                    return Err(NomBaseError::at_origin(
                        NomBaseErrorCode::DuplicateIdentifier,
                    ));
                }
                validate_block_tree_in_memory(sub_block, body_depth + 1, total_blocks)?;
            }
        }
    }
    Ok(())
}

/// Validates an Entity and its `deleted` block in memory per `NOM-SYNC-010` Step 1.2.
fn validate_entity_in_memory(
    entity: &EntityNode,
    deleted: &[DeletedBlockRecord],
) -> Result<(), NomBaseError> {
    validate_directive_name(&entity.directive)?;
    if entity.directive == "deleted" {
        return Err(NomBaseError::at_origin(NomBaseErrorCode::InvalidStructure));
    }
    if !nom_id::is_valid_entity_id(&entity.id) {
        return Err(NomBaseError::at_origin(NomBaseErrorCode::InvalidIdentifier));
    }
    validate_timestamp(entity.modified)?;
    let _ = validate_header_attributes(&entity.attributes, true)?;
    if entity.fields.len().saturating_add(entity.blocks.len()) > MAX_STMTS_PER_BLOCK {
        return Err(NomBaseError::at_origin(NomBaseErrorCode::LimitExceeded));
    }
    for field in &entity.fields {
        validate_field_in_memory(field)?;
    }

    let mut total_blocks: usize = 0;
    let mut top_ids = SmallIdSet::new();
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
        validate_block_tree_in_memory(block, 2, &mut total_blocks)?;
    }

    let _ = validate_deleted_records(deleted, &top_ids, CANONICAL_INDENT_WIDTH)?;
    Ok(())
}

/// Estimates initial byte capacity for one canonical [`BlockNode`] subtree without escape scans.
fn estimate_block_bytes(block: &BlockNode, header_depth: usize, indent_width: usize) -> usize {
    let header_indent = header_depth.saturating_mul(indent_width);
    let modified_bytes = if block.modified.is_some() {
        1_usize.saturating_add(NOM_UTC_TIMESTAMP_LEN)
    } else {
        0
    };
    let mut total = header_indent
        .saturating_add(block.directive.len())
        .saturating_add(1)
        .saturating_add(block.id.len())
        .saturating_add(modified_bytes)
        .saturating_add(estimate_header_attributes_bytes(&block.attributes))
        .saturating_add(3);
    for member in &block.children {
        match member {
            BlockMember::Field(field) => {
                total = total.saturating_add(estimate_field_bytes(
                    field,
                    header_depth + 1,
                    indent_width,
                ));
            }
            BlockMember::SubBlock(sub_block) => {
                total = total.saturating_add(estimate_block_bytes(
                    sub_block,
                    header_depth + 1,
                    indent_width,
                ));
            }
        }
    }
    total.saturating_add(header_indent).saturating_add(2)
}

/// Estimates initial byte capacity for [`format_canonical_entity_fields_block`].
fn estimate_entity_fields_block_bytes(entity: &EntityNode) -> usize {
    let mut total = entity
        .directive
        .len()
        .saturating_add(1)
        .saturating_add(entity.id.len())
        .saturating_add(1)
        .saturating_add(NOM_UTC_TIMESTAMP_LEN)
        .saturating_add(estimate_header_attributes_bytes(&entity.attributes))
        .saturating_add(5);
    for field in &entity.fields {
        total = total.saturating_add(estimate_field_bytes(field, 1, CANONICAL_INDENT_WIDTH));
    }
    total
}

/// Estimates initial byte capacity for one canonical [`FieldNode`] line without scanning escapes.
fn estimate_field_bytes(field: &FieldNode, depth: usize, indent_width: usize) -> usize {
    let mut total = depth
        .saturating_mul(indent_width)
        .saturating_add(field.name.len())
        .saturating_add(1);
    for argument in &field.arguments {
        let arg_bytes = match argument {
            ArgumentToken::BareWord(raw) => raw.len(),
            ArgumentToken::QuotedString(text) => text.len().saturating_add(2),
        };
        total = total.saturating_add(1).saturating_add(arg_bytes);
    }
    total
}

/// Estimates byte length of canonical header ` key=value` attributes.
fn estimate_header_attributes_bytes(attributes: &BTreeMap<String, String>) -> usize {
    attributes.iter().fold(0_usize, |acc, (key, value)| {
        acc.saturating_add(2)
            .saturating_add(key.len())
            .saturating_add(value.len())
    })
}

/// Validates a Field statement in memory per `NOM-SYNC-010` Step 1.2.
fn validate_field_in_memory(field: &FieldNode) -> Result<(), NomBaseError> {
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
        validate_argument_in_memory(argument)?;
    }
    Ok(())
}

/// Returns true when `records` are already sorted in ascending byte order by `block_id`.
fn is_deleted_sorted(records: &[DeletedBlockRecord]) -> bool {
    records.windows(2).all(|pair| match pair {
        [left, right] => left.block_id.as_bytes() <= right.block_id.as_bytes(),
        _ => true,
    })
}

/// Appends `depth * indent_width` ASCII spaces using static slice copies.
fn push_indent(depth: usize, indent_width: usize, output: &mut String) {
    let total_spaces = depth.saturating_mul(indent_width);
    if let Some(slice) = INDENT_SPACES.get(..total_spaces) {
        output.push_str(slice);
        return;
    }
    let mut remaining = total_spaces;
    while remaining > 0 {
        let chunk_length = remaining.min(INDENT_SPACES.len());
        if let Some(slice) = INDENT_SPACES.get(..chunk_length) {
            output.push_str(slice);
        }
        remaining -= chunk_length;
    }
}

/// Validates one lexical argument token against `NOM-LEX-001`, `NOM-LEX-003`, and `MAX_TOKEN_BYTES`,
/// returning its exact serialized byte length.
fn validate_argument(argument: &ArgumentToken) -> Result<usize, NomBaseError> {
    match argument {
        ArgumentToken::BareWord(raw) => {
            if raw.len() > MAX_TOKEN_BYTES {
                return Err(NomBaseError::at_origin(NomBaseErrorCode::LimitExceeded));
            }
            if !model::is_valid_bare_word(raw) {
                return Err(NomBaseError::at_origin(NomBaseErrorCode::UnexpectedToken));
            }
            Ok(raw.len())
        }
        ArgumentToken::QuotedString(text) => {
            let mut raw_token_bytes: usize = 2;
            for scalar in text.chars() {
                if !matches!(scalar, '\n' | '\r' | '\t') && model::is_forbidden_nom_scalar(scalar) {
                    return Err(NomBaseError::at_origin(NomBaseErrorCode::UnexpectedToken));
                }
                let escaped_length = match scalar {
                    '"' | '\\' | '\n' | '\r' | '\t' => 2,
                    other => other.len_utf8(),
                };
                raw_token_bytes = raw_token_bytes.saturating_add(escaped_length);
                if raw_token_bytes > MAX_TOKEN_BYTES {
                    return Err(NomBaseError::at_origin(NomBaseErrorCode::LimitExceeded));
                }
            }
            Ok(raw_token_bytes)
        }
    }
}

/// Validates `<block_id>` length (`LimitExceeded`) and safe-ASCII charset (`InvalidIdentifier`).
fn validate_block_id(block_id: &str) -> Result<(), NomBaseError> {
    if block_id.len() > MAX_IDENTIFIER_LENGTH {
        return Err(NomBaseError::at_origin(NomBaseErrorCode::LimitExceeded));
    }
    if !nom_id::is_valid_block_id(block_id) {
        return Err(NomBaseError::at_origin(NomBaseErrorCode::InvalidIdentifier));
    }
    Ok(())
}

/// Validates a Top-Level Block (`body_depth == 2`) or Nested Sub-Block (`body_depth` `3..=8`),
/// returning its exact serialized byte length.
///
/// Callers must validate `block.id` before invoking this function so `<block_id>` is validated once.
fn validate_block_tree(
    block: &BlockNode,
    body_depth: usize,
    indent_width: usize,
    total_blocks: &mut usize,
) -> Result<usize, NomBaseError> {
    if body_depth > MAX_NESTING_DEPTH || *total_blocks >= MAX_BLOCKS_PER_FILE {
        return Err(NomBaseError::at_origin(NomBaseErrorCode::LimitExceeded));
    }
    *total_blocks += 1;

    validate_directive_name(&block.directive)?;
    let expected_modified = body_depth == 2;
    if block.modified.is_some() != expected_modified {
        return Err(NomBaseError::at_origin(
            NomBaseErrorCode::InvalidBlockHeader,
        ));
    }
    if let Some(modified) = block.modified {
        validate_timestamp(modified)?;
    }
    let attribute_bytes = validate_header_attributes(&block.attributes, expected_modified)?;
    if block.children.len() > MAX_STMTS_PER_BLOCK {
        return Err(NomBaseError::at_origin(NomBaseErrorCode::LimitExceeded));
    }

    let header_depth = body_depth - 1;
    let header_indent = header_depth.saturating_mul(indent_width);
    let modified_bytes = if block.modified.is_some() {
        1_usize.saturating_add(NOM_UTC_TIMESTAMP_LEN)
    } else {
        0
    };
    let mut exact_bytes = header_indent
        .saturating_add(block.directive.len())
        .saturating_add(1)
        .saturating_add(block.id.len())
        .saturating_add(modified_bytes)
        .saturating_add(attribute_bytes)
        .saturating_add(3);

    let mut child_ids = SmallIdSet::new();
    for member in &block.children {
        match member {
            BlockMember::Field(field) => {
                let field_bytes = validate_field(field, body_depth, indent_width)?;
                exact_bytes = exact_bytes.saturating_add(field_bytes);
            }
            BlockMember::SubBlock(sub_block) => {
                validate_block_id(&sub_block.id)?;
                if !child_ids.insert(sub_block.id.as_str()) {
                    return Err(NomBaseError::at_origin(
                        NomBaseErrorCode::DuplicateIdentifier,
                    ));
                }
                let child_bytes =
                    validate_block_tree(sub_block, body_depth + 1, indent_width, total_blocks)?;
                exact_bytes = exact_bytes.saturating_add(child_bytes);
            }
        }
    }

    exact_bytes = exact_bytes.saturating_add(header_indent).saturating_add(2);
    Ok(exact_bytes)
}

/// Validates `deleted` count, `<block_id>` syntax, internal uniqueness, and disjointness from live
/// blocks, returning the exact serialized byte length of the `deleted` block (`0` when empty).
fn validate_deleted_records(
    deleted: &[DeletedBlockRecord],
    live_top_ids: &SmallIdSet<'_>,
    indent_width: usize,
) -> Result<usize, NomBaseError> {
    if deleted.is_empty() {
        return Ok(0);
    }
    if deleted.len() > MAX_DELETED_RECORDS {
        return Err(NomBaseError::at_origin(NomBaseErrorCode::LimitExceeded));
    }

    let mut exact_bytes = DELETED_BLOCK_HEADER.len();
    let mut seen = SmallIdSet::new();
    for record in deleted {
        validate_block_id(&record.block_id)?;
        validate_timestamp(record.deleted_at)?;
        if live_top_ids.contains(record.block_id.as_str()) || !seen.insert(record.block_id.as_str())
        {
            return Err(NomBaseError::at_origin(
                NomBaseErrorCode::DuplicateIdentifier,
            ));
        }
        let line_bytes = indent_width
            .saturating_add(6)
            .saturating_add(record.block_id.len())
            .saturating_add(1)
            .saturating_add(NOM_UTC_TIMESTAMP_LEN)
            .saturating_add(1);
        exact_bytes = exact_bytes.saturating_add(line_bytes);
    }

    Ok(exact_bytes.saturating_add(2))
}

/// Validates `<directive_name>` length (`LimitExceeded`) and character set (`InvalidDirectiveName`).
fn validate_directive_name(name: &str) -> Result<(), NomBaseError> {
    if name.len() > MAX_IDENTIFIER_LENGTH {
        return Err(NomBaseError::at_origin(NomBaseErrorCode::LimitExceeded));
    }
    if !nom_id::is_valid_directive_name(name) {
        return Err(NomBaseError::at_origin(
            NomBaseErrorCode::InvalidDirectiveName,
        ));
    }
    Ok(())
}

/// Validates Entity invariants, block counts, uniqueness scopes, and `deleted` disjointness,
/// returning the exact total serialized file length in UTF-8 bytes.
fn validate_entity(
    entity: &EntityNode,
    deleted: &[DeletedBlockRecord],
    indent_width: usize,
) -> Result<usize, NomBaseError> {
    validate_directive_name(&entity.directive)?;
    if entity.directive == "deleted" {
        return Err(NomBaseError::at_origin(NomBaseErrorCode::InvalidStructure));
    }
    if !nom_id::is_valid_entity_id(&entity.id) {
        return Err(NomBaseError::at_origin(NomBaseErrorCode::InvalidIdentifier));
    }
    validate_timestamp(entity.modified)?;
    let attribute_bytes = validate_header_attributes(&entity.attributes, true)?;
    if entity.fields.len().saturating_add(entity.blocks.len()) > MAX_STMTS_PER_BLOCK {
        return Err(NomBaseError::at_origin(NomBaseErrorCode::LimitExceeded));
    }

    let mut exact_bytes = NOM_FILE_HEADER
        .len()
        .saturating_add(entity.directive.len())
        .saturating_add(1)
        .saturating_add(entity.id.len())
        .saturating_add(1)
        .saturating_add(NOM_UTC_TIMESTAMP_LEN)
        .saturating_add(attribute_bytes)
        .saturating_add(3);

    let mut emitted_previous = false;
    for field in &entity.fields {
        let field_bytes = validate_field(field, 1, indent_width)?;
        exact_bytes = exact_bytes.saturating_add(field_bytes);
        emitted_previous = true;
    }

    let mut total_blocks: usize = 0;
    let mut top_ids = SmallIdSet::new();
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
        if emitted_previous {
            exact_bytes = exact_bytes.saturating_add(1);
        }
        let block_bytes = validate_block_tree(block, 2, indent_width, &mut total_blocks)?;
        exact_bytes = exact_bytes.saturating_add(block_bytes);
        emitted_previous = true;
    }

    exact_bytes = exact_bytes.saturating_add(2);
    let deleted_bytes = validate_deleted_records(deleted, &top_ids, indent_width)?;
    Ok(exact_bytes.saturating_add(deleted_bytes))
}

/// Validates a Field directive name and its non-empty argument tokens, returning exact line bytes.
fn validate_field(
    field: &FieldNode,
    depth: usize,
    indent_width: usize,
) -> Result<usize, NomBaseError> {
    validate_directive_name(&field.name)?;
    if field.arguments.is_empty() {
        return Err(NomBaseError::at_origin(
            NomBaseErrorCode::MissingDirectiveArgument,
        ));
    }
    if field.arguments.len() > MAX_ARGS_PER_STMT {
        return Err(NomBaseError::at_origin(NomBaseErrorCode::LimitExceeded));
    }
    let mut line_bytes = depth
        .saturating_mul(indent_width)
        .saturating_add(field.name.len())
        .saturating_add(1);
    for argument in &field.arguments {
        let argument_bytes = validate_argument(argument)?;
        line_bytes = line_bytes.saturating_add(1).saturating_add(argument_bytes);
    }
    Ok(line_bytes)
}

/// Validates header `attributes` bounds and `<attr-key>=<attr-value>` syntax, returning exact
/// canonical serialized byte length (`0` when empty).
fn validate_header_attributes(
    attributes: &BTreeMap<String, String>,
    allowed: bool,
) -> Result<usize, NomBaseError> {
    if !allowed {
        if !attributes.is_empty() {
            return Err(NomBaseError::at_origin(
                NomBaseErrorCode::InvalidBlockHeader,
            ));
        }
        return Ok(0);
    }
    if attributes.len() > MAX_HEADER_ATTRS {
        return Err(NomBaseError::at_origin(NomBaseErrorCode::LimitExceeded));
    }
    let mut extra_bytes: usize = 0;
    for (key, value) in attributes {
        if key.len() > MAX_IDENTIFIER_LENGTH || value.len() > MAX_HEADER_ATTR_VALUE_LENGTH {
            return Err(NomBaseError::at_origin(NomBaseErrorCode::LimitExceeded));
        }
        if !model::is_valid_header_attr_key(key) || !model::is_valid_header_attr_value(value) {
            return Err(NomBaseError::at_origin(
                NomBaseErrorCode::InvalidBlockHeader,
            ));
        }
        extra_bytes = extra_bytes
            .saturating_add(1)
            .saturating_add(key.len())
            .saturating_add(1)
            .saturating_add(value.len());
    }
    Ok(extra_bytes)
}

/// Validates an in-memory [`NomUtcTimestamp`] against `NOM-TYPE-001` calendar and clock bounds.
fn validate_timestamp(timestamp: NomUtcTimestamp) -> Result<(), NomBaseError> {
    if !timestamp.is_valid() {
        return Err(NomBaseError::at_origin(NomBaseErrorCode::InvalidTimestamp));
    }
    Ok(())
}

/// Emits a single `BareWord` or escaped `QuotedString` token (`NOM-SER-002`).
fn write_argument(argument: &ArgumentToken, output: &mut String) {
    match argument {
        ArgumentToken::BareWord(raw) => output.push_str(raw),
        ArgumentToken::QuotedString(text) => write_quoted_string(text, output),
    }
}

/// Emits a Top-Level Block (`header_depth == 1`) or Nested Sub-Block (`header_depth` `2..=7`).
fn write_block(block: &BlockNode, header_depth: usize, indent_width: usize, output: &mut String) {
    push_indent(header_depth, indent_width, output);
    output.push_str(&block.directive);
    output.push(' ');
    output.push_str(&block.id);
    if let Some(modified) = block.modified {
        output.push(' ');
        modified.write_ascii_to(output);
        write_header_attributes(&block.attributes, output);
    }
    output.push_str(" {\n");

    for member in &block.children {
        match member {
            BlockMember::Field(field) => write_field(field, header_depth + 1, indent_width, output),
            BlockMember::SubBlock(sub_block) => {
                write_block(sub_block, header_depth + 1, indent_width, output);
            }
        }
    }

    push_indent(header_depth, indent_width, output);
    output.push_str("}\n");
}

/// Emits canonically sorted ` <key>=<value>` header attributes on Entity or Top-Level Block lines.
fn write_header_attributes(attributes: &BTreeMap<String, String>, output: &mut String) {
    for (key, value) in attributes {
        output.push(' ');
        output.push_str(key);
        output.push('=');
        output.push_str(value);
    }
}

/// Emits the non-empty trailing `deleted` block in the caller-supplied sorted order.
fn write_deleted_block<'a>(
    records: impl IntoIterator<Item = &'a DeletedBlockRecord>,
    indent_width: usize,
    output: &mut String,
) {
    output.push_str(DELETED_BLOCK_HEADER);
    for record in records {
        push_indent(1, indent_width, output);
        output.push_str("block ");
        output.push_str(&record.block_id);
        output.push(' ');
        record.deleted_at.write_ascii_to(output);
        output.push('\n');
    }
    output.push_str("}\n");
}

/// Emits the root Entity block following `NOM-SER-002`.
fn write_entity(entity: &EntityNode, indent_width: usize, output: &mut String) {
    output.push_str(&entity.directive);
    output.push(' ');
    output.push_str(&entity.id);
    output.push(' ');
    entity.modified.write_ascii_to(output);
    write_header_attributes(&entity.attributes, output);
    output.push_str(" {\n");
    let mut emitted_previous = false;
    for field in &entity.fields {
        write_field(field, 1, indent_width, output);
        emitted_previous = true;
    }
    for block in &entity.blocks {
        if emitted_previous {
            output.push('\n');
        }
        write_block(block, 1, indent_width, output);
        emitted_previous = true;
    }
    output.push_str("}\n");
}

/// Emits one canonical Field statement at `depth`.
fn write_field(field: &FieldNode, depth: usize, indent_width: usize, output: &mut String) {
    push_indent(depth, indent_width, output);
    output.push_str(&field.name);
    for argument in &field.arguments {
        output.push(' ');
        write_argument(argument, output);
    }
    output.push('\n');
}

/// Emits an escaped double-quoted string by bulk-slicing escape-free runs (`NOM-SER-002`).
fn write_quoted_string(text: &str, output: &mut String) {
    output.push('"');
    let mut chunk_start: usize = 0;
    for (index, byte) in text.bytes().enumerate() {
        let escaped = match byte {
            b'"' => "\\\"",
            b'\\' => "\\\\",
            b'\n' => "\\n",
            b'\r' => "\\r",
            b'\t' => "\\t",
            _ => continue,
        };
        if chunk_start < index {
            if let Some(clean_slice) = text.get(chunk_start..index) {
                output.push_str(clean_slice);
            }
        }
        output.push_str(escaped);
        chunk_start = index + 1;
    }
    if let Some(tail) = text.get(chunk_start..) {
        output.push_str(tail);
    }
    output.push('"');
}

#[cfg(test)]
mod tests {
    use crate::nom_base::parser;
    use crate::NomUtcTimestamp;

    use super::*;

    #[test]
    fn serializer_validates_in_memory_models_and_omits_empty_deleted() {
        let timestamp = NomUtcTimestamp::parse_strict("2026-12-05T12:00:00Z").expect("valid ts");
        let file = FileNode {
            deleted: Vec::new(),
            entity: EntityNode {
                attributes: BTreeMap::new(),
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
        assert_eq!(
            parser::parse_nom_base_str(&rendered).expect("reparse"),
            file
        );

        let mut bad_nested_timestamp = file.clone();
        bad_nested_timestamp.entity.blocks.push(BlockNode {
            attributes: BTreeMap::new(),
            children: vec![BlockMember::SubBlock(BlockNode {
                attributes: BTreeMap::new(),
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
            serialize_nom_base(&bad_nested_timestamp)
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

    #[test]
    fn serialize_nom_base_with_indent_supports_custom_widths_clamping_escapes_and_deleted() {
        let timestamp = NomUtcTimestamp::parse_strict("2026-12-05T12:00:00Z").expect("valid ts");
        let file = FileNode {
            deleted: vec![
                DeletedBlockRecord {
                    block_id: "z-old".to_owned(),
                    deleted_at: timestamp,
                },
                DeletedBlockRecord {
                    block_id: "a-old".to_owned(),
                    deleted_at: timestamp,
                },
            ],
            entity: EntityNode {
                attributes: BTreeMap::new(),
                blocks: vec![BlockNode {
                    attributes: BTreeMap::new(),
                    children: vec![
                        BlockMember::Field(FieldNode {
                            argument_spans: Vec::new(),
                            arguments: vec![ArgumentToken::QuotedString(
                                "Übersicht \"a\\b\"\nline\t2\r".to_owned(),
                            )],
                            name: "text".to_owned(),
                            span: None,
                        }),
                        BlockMember::SubBlock(BlockNode {
                            attributes: BTreeMap::new(),
                            children: vec![BlockMember::Field(FieldNode {
                                argument_spans: Vec::new(),
                                arguments: vec![ArgumentToken::QuotedString(
                                    "plain clean UTF-8 日本語".to_owned(),
                                )],
                                name: "note".to_owned(),
                                span: None,
                            })],
                            directive: "child".to_owned(),
                            id: "sub1".to_owned(),
                            modified: None,
                            span: None,
                        }),
                    ],
                    directive: "section".to_owned(),
                    id: "blk1".to_owned(),
                    modified: Some(timestamp),
                    span: None,
                }],
                directive: "document".to_owned(),
                fields: vec![FieldNode {
                    argument_spans: Vec::new(),
                    arguments: vec![ArgumentToken::BareWord("0.1.0".to_owned())],
                    name: "schema".to_owned(),
                    span: None,
                }],
                id: "8jKaCdOkD2".to_owned(),
                modified: timestamp,
                span: None,
            },
            nom_version: NOM_BASE_VERSION.to_owned(),
        };

        let two_space = serialize_nom_base_with_indent(&file, 2).expect("2-space serialize");
        let expected_two_space = concat!(
            "NOM 1.0.0\n\n",
            "document 8jKaCdOkD2 2026-12-05T12:00:00Z {\n",
            "  schema 0.1.0\n\n",
            "  section blk1 2026-12-05T12:00:00Z {\n",
            "    text \"Übersicht \\\"a\\\\b\\\"\\nline\\t2\\r\"\n",
            "    child sub1 {\n",
            "      note \"plain clean UTF-8 日本語\"\n",
            "    }\n",
            "  }\n",
            "}\n\n",
            "deleted {\n",
            "  block a-old 2026-12-05T12:00:00Z\n",
            "  block z-old 2026-12-05T12:00:00Z\n",
            "}\n",
        );
        assert_eq!(two_space, expected_two_space);

        let reparsed = parser::parse_nom_base_str(&two_space).expect("reparse 2-space");
        assert_eq!(
            serialize_nom_base(&reparsed).expect("default 4-space"),
            serialize_nom_base_with_indent(&reparsed, 4).expect("explicit 4-space")
        );

        let clamped_low = serialize_nom_base_with_indent(&reparsed, 0).expect("clamp 0 -> 1");
        assert!(clamped_low.contains("\n schema 0.1.0\n"));
        let clamped_high = serialize_nom_base_with_indent(&reparsed, 99).expect("clamp 99 -> 8");
        assert!(clamped_high.contains("\n        schema 0.1.0\n"));
    }

    #[test]
    fn serializer_rejects_oversized_file_before_allocation() {
        let timestamp = NomUtcTimestamp::parse_strict("2026-12-05T12:00:00Z").expect("valid ts");
        let chunk = "a".repeat(MAX_TOKEN_BYTES - 2);
        let fields: Vec<FieldNode> = (0..70)
            .map(|_| FieldNode {
                argument_spans: Vec::new(),
                arguments: vec![ArgumentToken::QuotedString(chunk.clone())],
                name: "payload".to_owned(),
                span: None,
            })
            .collect();
        let oversized = FileNode {
            deleted: Vec::new(),
            entity: EntityNode {
                attributes: BTreeMap::new(),
                blocks: Vec::new(),
                directive: "document".to_owned(),
                fields,
                id: "8jKaCdOkD2".to_owned(),
                modified: timestamp,
                span: None,
            },
            nom_version: NOM_BASE_VERSION.to_owned(),
        };
        assert_eq!(
            serialize_nom_base(&oversized)
                .expect_err("file > MAX_FILE_BYTES must fail")
                .code,
            NomBaseErrorCode::LimitExceeded
        );
        // NOM-SYNC-010 Step 1.2: in-memory validation defers MAX_FILE_BYTES to Step 6.
        assert!(validate_nom_base_in_memory(&oversized).is_ok());

        let formatted_entity = format_canonical_entity_fields_block(&EntityNode {
            attributes: BTreeMap::new(),
            blocks: vec![BlockNode {
                attributes: BTreeMap::new(),
                children: Vec::new(),
                directive: "text".to_owned(),
                id: "ignored".to_owned(),
                modified: Some(timestamp),
                span: None,
            }],
            directive: "document".to_owned(),
            fields: vec![FieldNode {
                argument_spans: Vec::new(),
                arguments: vec![ArgumentToken::BareWord("0.1.0".to_owned())],
                name: "doc_spec".to_owned(),
                span: None,
            }],
            id: "8jKaCdOkD2".to_owned(),
            modified: timestamp,
            span: None,
        });
        assert_eq!(
            formatted_entity,
            "document 8jKaCdOkD2 2026-12-05T12:00:00Z {\n    doc_spec 0.1.0\n}\n"
        );

        let formatted_block = format_canonical_top_level_block(&BlockNode {
            attributes: BTreeMap::new(),
            children: vec![BlockMember::Field(FieldNode {
                argument_spans: Vec::new(),
                arguments: vec![ArgumentToken::QuotedString("Hi".to_owned())],
                name: "body".to_owned(),
                span: None,
            })],
            directive: "text".to_owned(),
            id: "blk1".to_owned(),
            modified: Some(timestamp),
            span: None,
        });
        assert_eq!(
            formatted_block,
            "    text blk1 2026-12-05T12:00:00Z {\n        body \"Hi\"\n    }\n"
        );
    }

    const fn raw_timestamp(
        year: u16,
        month: u8,
        day: u8,
        hour: u8,
        minute: u8,
        second: u8,
    ) -> NomUtcTimestamp {
        NomUtcTimestamp {
            day,
            hour,
            minute,
            month,
            second,
            year,
        }
    }

    #[test]
    fn serializer_rejects_invalid_in_memory_timestamps() {
        let valid_timestamp =
            NomUtcTimestamp::parse_strict("2026-12-05T12:00:00Z").expect("valid ts");
        let base_file = FileNode {
            deleted: Vec::new(),
            entity: EntityNode {
                attributes: BTreeMap::new(),
                blocks: vec![BlockNode {
                    attributes: BTreeMap::new(),
                    children: Vec::new(),
                    directive: "text".to_owned(),
                    id: "blk1".to_owned(),
                    modified: Some(valid_timestamp),
                    span: None,
                }],
                directive: "document".to_owned(),
                fields: Vec::new(),
                id: "8jKaCdOkD2".to_owned(),
                modified: valid_timestamp,
                span: None,
            },
            nom_version: NOM_BASE_VERSION.to_owned(),
        };

        let invalid_timestamps = [
            raw_timestamp(2026, 2, 30, 25, 99, 99),
            raw_timestamp(0, 1, 1, 0, 0, 0),
            raw_timestamp(10_000, 1, 1, 0, 0, 0),
            raw_timestamp(2026, 2, 29, 0, 0, 0),
            raw_timestamp(1900, 2, 29, 0, 0, 0),
            raw_timestamp(2026, 0, 1, 0, 0, 0),
            raw_timestamp(2026, 13, 1, 0, 0, 0),
            raw_timestamp(2026, 1, 0, 0, 0, 0),
            raw_timestamp(2026, 1, 1, 24, 0, 0),
            raw_timestamp(2026, 1, 1, 0, 60, 0),
            raw_timestamp(2026, 1, 1, 0, 0, 60),
        ];

        for invalid in invalid_timestamps {
            let mut bad_entity = base_file.clone();
            bad_entity.entity.modified = invalid;
            assert_eq!(
                serialize_nom_base(&bad_entity).expect_err("invalid entity timestamp must fail"),
                NomBaseError::at_origin(NomBaseErrorCode::InvalidTimestamp),
                "expected InvalidTimestamp for entity timestamp {invalid:?}"
            );

            let mut bad_block = base_file.clone();
            bad_block.entity.blocks[0].modified = Some(invalid);
            assert_eq!(
                serialize_nom_base(&bad_block).expect_err("invalid block timestamp must fail"),
                NomBaseError::at_origin(NomBaseErrorCode::InvalidTimestamp),
                "expected InvalidTimestamp for block timestamp {invalid:?}"
            );

            let mut bad_deleted = base_file.clone();
            bad_deleted.deleted.push(DeletedBlockRecord {
                block_id: "old1".to_owned(),
                deleted_at: invalid,
            });
            assert_eq!(
                serialize_nom_base(&bad_deleted).expect_err("invalid deleted timestamp must fail"),
                NomBaseError::at_origin(NomBaseErrorCode::InvalidTimestamp),
                "expected InvalidTimestamp for deleted timestamp {invalid:?}"
            );
        }

        for valid_edge in [
            "0001-01-01T00:00:00Z",
            "2000-02-29T00:00:00Z",
            "2024-02-29T23:59:59Z",
            "9999-12-31T23:59:59Z",
        ] {
            let mut edge_file = base_file.clone();
            let edge_ts = NomUtcTimestamp::parse_strict(valid_edge).expect("valid edge ts");
            edge_file.entity.modified = edge_ts;
            edge_file.entity.blocks[0].modified = Some(edge_ts);
            edge_file.deleted.push(DeletedBlockRecord {
                block_id: "old1".to_owned(),
                deleted_at: edge_ts,
            });
            assert!(
                serialize_nom_base(&edge_file).is_ok(),
                "valid edge timestamp `{valid_edge}` must serialize"
            );
        }
    }

    #[test]
    fn serializer_emits_sorted_header_attributes_and_rejects_invalid_or_nested_attrs() {
        let timestamp = NomUtcTimestamp::parse_strict("2026-12-05T12:00:00Z").expect("valid ts");
        let file = FileNode {
            deleted: Vec::new(),
            entity: EntityNode {
                attributes: BTreeMap::from([
                    ("fixed".to_owned(), "all".to_owned()),
                    ("acme::mode".to_owned(), "strict".to_owned()),
                ]),
                blocks: vec![BlockNode {
                    attributes: BTreeMap::from([
                        ("z_rank".to_owned(), "2".to_owned()),
                        ("fixed".to_owned(), "top".to_owned()),
                    ]),
                    children: vec![BlockMember::SubBlock(BlockNode {
                        attributes: BTreeMap::new(),
                        children: Vec::new(),
                        directive: "item".to_owned(),
                        id: "s1".to_owned(),
                        modified: None,
                        span: None,
                    })],
                    directive: "properties".to_owned(),
                    id: "p1".to_owned(),
                    modified: Some(timestamp),
                    span: None,
                }],
                directive: "document".to_owned(),
                fields: vec![FieldNode {
                    argument_spans: Vec::new(),
                    arguments: vec![ArgumentToken::BareWord("0.1.0".to_owned())],
                    name: "doc_spec".to_owned(),
                    span: None,
                }],
                id: "8jKaCdOkD2".to_owned(),
                modified: timestamp,
                span: None,
            },
            nom_version: NOM_BASE_VERSION.to_owned(),
        };

        let rendered = serialize_nom_base(&file).expect("valid serialize with attrs");
        let expected = concat!(
            "NOM 1.0.0\n\n",
            "document 8jKaCdOkD2 2026-12-05T12:00:00Z acme::mode=strict fixed=all {\n",
            "    doc_spec 0.1.0\n\n",
            "    properties p1 2026-12-05T12:00:00Z fixed=top z_rank=2 {\n",
            "        item s1 {\n",
            "        }\n",
            "    }\n",
            "}\n",
        );
        assert_eq!(rendered, expected);
        assert_eq!(
            parser::parse_nom_base_str(&rendered).expect("round-trip attrs"),
            file
        );
        assert_eq!(
            format_canonical_entity_fields_block(&file.entity),
            "document 8jKaCdOkD2 2026-12-05T12:00:00Z acme::mode=strict fixed=all {\n    doc_spec 0.1.0\n}\n"
        );
        assert_eq!(
            format_canonical_top_level_block(&file.entity.blocks[0]),
            "    properties p1 2026-12-05T12:00:00Z fixed=top z_rank=2 {\n        item s1 {\n        }\n    }\n"
        );

        let mut bad_sub_block_attr = file.clone();
        if let BlockMember::SubBlock(sub_block) =
            &mut bad_sub_block_attr.entity.blocks[0].children[0]
        {
            sub_block
                .attributes
                .insert("fixed".to_owned(), "top".to_owned());
        }
        assert_eq!(
            serialize_nom_base(&bad_sub_block_attr)
                .expect_err("nested sub-block attrs forbidden")
                .code,
            NomBaseErrorCode::InvalidBlockHeader
        );
        assert_eq!(
            validate_nom_base_in_memory(&bad_sub_block_attr)
                .expect_err("in-memory nested sub-block attrs forbidden")
                .code,
            NomBaseErrorCode::InvalidBlockHeader
        );

        let mut bad_attr_key = file.clone();
        bad_attr_key
            .entity
            .attributes
            .insert("BadKey".to_owned(), "1".to_owned());
        assert_eq!(
            serialize_nom_base(&bad_attr_key)
                .expect_err("uppercase attr key forbidden")
                .code,
            NomBaseErrorCode::InvalidBlockHeader
        );

        let mut too_many_attrs = file;
        too_many_attrs.entity.attributes.clear();
        for index in 0..=MAX_HEADER_ATTRS {
            too_many_attrs
                .entity
                .attributes
                .insert(format!("k{index}"), "1".to_owned());
        }
        assert_eq!(
            serialize_nom_base(&too_many_attrs)
                .expect_err("too many attrs must fail")
                .code,
            NomBaseErrorCode::LimitExceeded
        );
    }

    #[test]
    fn serializer_small_id_set_spills_past_linear_limit_and_preserves_canonical_bytes() {
        let timestamp = NomUtcTimestamp::parse_strict("2026-12-05T12:00:00Z").expect("valid ts");
        let mut blocks = Vec::new();
        for index in 0..12_usize {
            let mut sub_children = Vec::new();
            for sub_index in 0..10_usize {
                sub_children.push(BlockMember::SubBlock(BlockNode {
                    attributes: BTreeMap::new(),
                    children: vec![BlockMember::Field(FieldNode {
                        argument_spans: Vec::new(),
                        arguments: vec![ArgumentToken::QuotedString(format!("v{sub_index}"))],
                        name: "body".to_owned(),
                        span: None,
                    })],
                    directive: "sub".to_owned(),
                    id: format!("s{sub_index:02}"),
                    modified: None,
                    span: None,
                }));
            }
            blocks.push(BlockNode {
                attributes: BTreeMap::new(),
                children: sub_children,
                directive: "section".to_owned(),
                id: format!("b{index:02}"),
                modified: Some(timestamp),
                span: None,
            });
        }
        let deleted: Vec<DeletedBlockRecord> = (0..12_usize)
            .map(|index| DeletedBlockRecord {
                block_id: format!("d{index:02}"),
                deleted_at: timestamp,
            })
            .collect();

        let file = FileNode {
            deleted,
            entity: EntityNode {
                attributes: BTreeMap::new(),
                blocks,
                directive: "document".to_owned(),
                fields: vec![FieldNode {
                    argument_spans: Vec::new(),
                    arguments: vec![ArgumentToken::BareWord("1.0.0".to_owned())],
                    name: "doc_spec".to_owned(),
                    span: None,
                }],
                id: "8jKaCdOkD2".to_owned(),
                modified: timestamp,
                span: None,
            },
            nom_version: NOM_BASE_VERSION.to_owned(),
        };

        validate_nom_base_in_memory(&file).expect("in-memory validation with >8 siblings");
        let rendered = serialize_nom_base(&file).expect("serialize >8 siblings");
        let reparsed = parser::parse_nom_base_str(&rendered).expect("reparse >8 siblings");
        assert_eq!(reparsed, file);
        assert_eq!(
            serialize_nom_base(&reparsed).expect("re-serialize"),
            rendered
        );

        let mut dup_after_spill = file.clone();
        dup_after_spill.entity.blocks[11].id = "b00".to_owned();
        assert_eq!(
            serialize_nom_base(&dup_after_spill)
                .expect_err("duplicate top-level block after spill")
                .code,
            NomBaseErrorCode::DuplicateIdentifier
        );
        assert_eq!(
            validate_nom_base_in_memory(&dup_after_spill)
                .expect_err("in-memory duplicate top-level block after spill")
                .code,
            NomBaseErrorCode::DuplicateIdentifier
        );

        let mut dup_deleted_collision = file;
        dup_deleted_collision.deleted[10].block_id = "b11".to_owned();
        assert_eq!(
            serialize_nom_base(&dup_deleted_collision)
                .expect_err("deleted tombstone colliding with live block after spill")
                .code,
            NomBaseErrorCode::DuplicateIdentifier
        );
    }
}
