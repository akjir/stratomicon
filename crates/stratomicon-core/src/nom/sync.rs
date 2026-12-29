// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Pure, rule-blind `NOM Sync 1.0.0` Sync-Aware Writer and comment-preserving `NOM 1.0.0` formatter
//! operating strictly on [`FileNode`] (`NOM-SYNC-003`, `NOM-SYNC-005`, `NOM-SYNC-007`, `NOM-SYNC-008`).

use std::collections::{BTreeMap, HashMap, HashSet};

use stratomicon_library::nom_base::model::{
    MAX_DELETED_RECORDS, MAX_FILE_BYTES, MAX_IDENTIFIER_LENGTH,
};
use stratomicon_library::nom_base::{
    parse_nom_base_str, serialize_nom_base, BlockMember, BlockNode, DeletedBlockRecord, FileNode,
    NomBaseError, NomBaseErrorCode, NOM_BASE_VERSION,
};
use stratomicon_library::{is_valid_block_id, NomUtcTimestamp, SECONDS_PER_DAY};

use crate::error::CoreError;

/// Default tombstone retention window in days (`NOM-SYNC-008`).
pub const DEFAULT_TOMBSTONE_RETENTION_DAYS: i64 = 30;

/// Maximum tombstone retention window in days accepted from configuration.
pub const MAX_TOMBSTONE_RETENTION_DAYS: i64 = 3_650;

/// Canonical 4-space indentation width emitted by `NOM Base 1.0.0` serialization.
const CANONICAL_NOM_INDENT_WIDTH: usize = 4;

/// Extra byte headroom reserved when formatting comment-bearing `NOM 1.0.0` source lines.
const FORMAT_OUTPUT_EXTRA_CAPACITY: usize = 64;

/// Pre-built static slice of 64 ASCII spaces covering max depth (`8`) times max tab width (`8`).
const STATIC_INDENT_SPACES: &str =
    "                                                                ";

/// Formats Layer-1-valid `NOM 1.0.0` source with `indent_width` space indentation while preserving
/// `#` comments across brace depths `0..=8` and verifying `NOM-MODEL-003` structural equality.
///
/// # Errors
///
/// Returns [`CoreError::NomBase`] if `raw_source` fails Layer 1 `NOM Base 1.0.0` parsing or
/// formatted output exceeds [`MAX_FILE_BYTES`].
pub(crate) fn format_nom_base_source(
    raw_source: &str,
    indent_width: usize,
) -> Result<String, CoreError> {
    let original = parse_nom_base_str(raw_source)?;
    if indent_width == CANONICAL_NOM_INDENT_WIDTH && !source_contains_comment(raw_source) {
        return Ok(serialize_nom_base(&original)?);
    }

    let formatted = format_lines_preserving_comments(raw_source, indent_width)?;
    let reparsed = parse_nom_base_str(&formatted)?;
    if reparsed != original {
        return Ok(serialize_nom_base(&original)?);
    }
    Ok(formatted)
}

/// Reconciles a locally edited [`FileNode`] against `previous` following `NOM Sync 1.0.0` rules.
///
/// Enforces:
/// - `NOM-SYNC-004`: Rejects invalid or out-of-range `now_utc` and malformed tombstone records
///   prior to mutation or expiry pruning.
/// - `NOM-SYNC-003` #3: `entity.id` and `entity.directive` remain immutable against `previous`.
/// - `NOM-SYNC-003` / `NOM-SYNC-005`: Only modified Top-Level Blocks advance `modified = max(now, previous + 1s)`;
///   unchanged blocks preserve their previous `modified` verbatim. Entity-level `modified` advances
///   only when Entity header `attributes`, direct Entity Fields, or the ordered list of Top-Level
///   Block IDs changed.
/// - `NOM-SYNC-007` / `NOM-SYNC-008`: Removed Top-Level Blocks record tombstones
///   `(block_id, max(now_utc, block.modified + 1s))`, active tombstones reject `<block_id>` reuse
///   with `DuplicateIdentifier`, and tombstones older than `retention_days` (`1..=3650`) are pruned
///   without advancing `entity.modified`.
///
/// # Errors
///
/// Returns [`CoreError::EntityIdMismatch`], [`CoreError::EntityDirectiveMismatch`],
/// [`CoreError::ConfigInvalidValue`], or [`CoreError::NomBase`] when identity immutability,
/// `retention_days` bounds, timestamp advancement, active tombstone protection, or Layer 1 bounds fail.
pub(crate) fn reconcile_local_save(
    previous: Option<&FileNode>,
    mut candidate: FileNode,
    now_utc: NomUtcTimestamp,
    retention_days: i64,
) -> Result<FileNode, CoreError> {
    if !(1..=MAX_TOMBSTONE_RETENTION_DAYS).contains(&retention_days) {
        return Err(CoreError::ConfigInvalidValue { line: 1 });
    }
    if !now_utc.is_valid() {
        return Err(CoreError::NomBase(NomBaseError::at_origin(
            NomBaseErrorCode::InvalidTimestamp,
        )));
    }
    if candidate.nom_version != NOM_BASE_VERSION {
        return Err(CoreError::NomBase(NomBaseError::at_origin(
            NomBaseErrorCode::UnsupportedVersion,
        )));
    }

    let Some(previous_file) = previous else {
        return reconcile_initial_file(candidate, now_utc, retention_days);
    };

    if candidate.entity.id != previous_file.entity.id {
        return Err(CoreError::EntityIdMismatch);
    }
    if candidate.entity.directive != previous_file.entity.directive {
        return Err(CoreError::EntityDirectiveMismatch);
    }

    let previous_blocks = index_top_level_blocks(&previous_file.entity.blocks);
    for block in &mut candidate.entity.blocks {
        clear_nested_block_timestamps(block);
        if let Some(previous_block) = previous_blocks.get(block.id.as_str()) {
            if block_body_equals(previous_block, block) {
                block.modified = previous_block.modified;
            } else {
                let baseline = previous_block
                    .modified
                    .unwrap_or(previous_file.entity.modified);
                block.modified = Some(advance_monotonic(baseline, now_utc)?);
            }
        } else {
            block.modified = Some(now_utc);
        }
    }

    let entity_changed = previous_file.entity.attributes != candidate.entity.attributes
        || previous_file.entity.fields != candidate.entity.fields
        || block_order_changed(previous_file, &candidate);
    candidate.entity.modified = if entity_changed {
        advance_monotonic(previous_file.entity.modified, now_utc)?
    } else {
        previous_file.entity.modified
    };

    candidate.deleted = reconcile_tombstones(
        previous_file,
        &candidate.entity.blocks,
        &candidate.deleted,
        now_utc,
        retention_days,
    )?;
    Ok(candidate)
}

/// Advances `previous` monotonically to `max(now_utc, previous + 1s)` (`NOM-SYNC-004`/`005`).
fn advance_monotonic(
    previous: NomUtcTimestamp,
    now_utc: NomUtcTimestamp,
) -> Result<NomUtcTimestamp, CoreError> {
    NomUtcTimestamp::advance_for_mutation(previous, now_utc).ok_or_else(|| {
        CoreError::NomBase(NomBaseError::at_origin(NomBaseErrorCode::InvalidTimestamp))
    })
}

/// Compares two Top-Level Blocks structurally ignoring their Top-Level `modified` timestamp and spans.
fn block_body_equals(left: &BlockNode, right: &BlockNode) -> bool {
    left.directive == right.directive
        && left.attributes == right.attributes
        && left.children == right.children
}

/// Returns true when the ordered list of Top-Level Block IDs differs between `previous` and `candidate`.
fn block_order_changed(previous: &FileNode, candidate: &FileNode) -> bool {
    if previous.entity.blocks.len() != candidate.entity.blocks.len() {
        return true;
    }
    previous
        .entity
        .blocks
        .iter()
        .zip(candidate.entity.blocks.iter())
        .any(|(left, right)| left.id != right.id)
}

/// Clears `modified` recursively on all Nested Sub-Blocks inside `top_block` (`NOM-MODEL-002`).
fn clear_nested_block_timestamps(top_block: &mut BlockNode) {
    let mut stack: Vec<&mut BlockNode> = Vec::new();
    collect_child_sub_blocks(&mut top_block.children, &mut stack);
    while let Some(sub_block) = stack.pop() {
        sub_block.modified = None;
        collect_child_sub_blocks(&mut sub_block.children, &mut stack);
    }
}

/// Pushes mutable references to direct Nested Sub-Blocks from `members` onto `stack`.
fn collect_child_sub_blocks<'a>(
    members: &'a mut [BlockMember],
    stack: &mut Vec<&'a mut BlockNode>,
) {
    for member in members {
        if let BlockMember::SubBlock(child) = member {
            stack.push(child);
        }
    }
}

/// Formats raw `NOM 1.0.0` lines with `indent_width` spaces per nesting depth while preserving
/// comments and strictly enforcing [`MAX_FILE_BYTES`] before appending each line.
fn format_lines_preserving_comments(
    raw_source: &str,
    indent_width: usize,
) -> Result<String, CoreError> {
    let initial_capacity = raw_source
        .len()
        .saturating_add(FORMAT_OUTPUT_EXTRA_CAPACITY)
        .min(MAX_FILE_BYTES);
    let mut output = String::with_capacity(initial_capacity);
    let mut depth: usize = 0;
    let mut pending_blank_line = false;

    for raw_line in raw_source.lines() {
        let trimmed = raw_line.trim();
        if trimmed.is_empty() {
            if !output.is_empty() {
                pending_blank_line = true;
            }
            continue;
        }
        let effective_depth = if trimmed.starts_with('}') {
            depth.saturating_sub(1)
        } else {
            depth
        };
        let blank_bytes = usize::from(pending_blank_line);
        let indent_spaces = effective_depth.saturating_mul(indent_width);
        let next_length = output
            .len()
            .saturating_add(blank_bytes)
            .saturating_add(indent_spaces)
            .saturating_add(trimmed.len())
            .saturating_add(1);
        if next_length > MAX_FILE_BYTES {
            return Err(CoreError::NomBase(NomBaseError::at_origin(
                NomBaseErrorCode::LimitExceeded,
            )));
        }
        if next_length > output.capacity() {
            let target_capacity = next_length
                .max(output.capacity().saturating_mul(2))
                .min(MAX_FILE_BYTES);
            output.reserve_exact(target_capacity.saturating_sub(output.len()));
        }
        if pending_blank_line {
            output.push('\n');
            pending_blank_line = false;
        }
        push_indent_spaces(&mut output, indent_spaces);
        output.push_str(trimmed);
        output.push('\n');
        depth = update_brace_depth_for_line(depth, trimmed);
    }

    Ok(output)
}

/// Builds a fast lookup map from Top-Level `<block_id>` to its previous [`BlockNode`].
fn index_top_level_blocks(blocks: &[BlockNode]) -> HashMap<&str, &BlockNode> {
    let mut indexed = HashMap::with_capacity(blocks.len());
    for block in blocks {
        indexed.insert(block.id.as_str(), block);
    }
    indexed
}

/// Appends `total_spaces` ASCII spaces to `output` in static chunks without temporary heap allocations.
fn push_indent_spaces(output: &mut String, total_spaces: usize) {
    if total_spaces == 0 {
        return;
    }
    if let Some(slice) = STATIC_INDENT_SPACES.get(..total_spaces) {
        output.push_str(slice);
        return;
    }
    let mut remaining = total_spaces;
    while remaining > 0 {
        let chunk_length = remaining.min(STATIC_INDENT_SPACES.len());
        if let Some(slice) = STATIC_INDENT_SPACES.get(..chunk_length) {
            output.push_str(slice);
        }
        remaining -= chunk_length;
    }
}

/// Reconciles an initial unsaved [`FileNode`] by stamping `now_utc`, pruning expired tombstones,
/// and enforcing `NOM-SYNC-008` #5 active tombstone protection.
fn reconcile_initial_file(
    mut candidate: FileNode,
    now_utc: NomUtcTimestamp,
    retention_days: i64,
) -> Result<FileNode, CoreError> {
    if candidate.deleted.len() > MAX_DELETED_RECORDS {
        return Err(CoreError::NomBase(NomBaseError::at_origin(
            NomBaseErrorCode::LimitExceeded,
        )));
    }
    candidate.entity.modified = now_utc;
    let mut live_ids = HashSet::with_capacity(candidate.entity.blocks.len());
    for block in &mut candidate.entity.blocks {
        block.modified = Some(now_utc);
        clear_nested_block_timestamps(block);
        live_ids.insert(block.id.clone());
    }

    let retention_seconds = retention_days.saturating_mul(SECONDS_PER_DAY);
    let now_seconds = now_utc.to_utc_seconds();
    let mut merged: BTreeMap<String, NomUtcTimestamp> = BTreeMap::new();
    for record in &candidate.deleted {
        validate_deleted_record(record)?;
        if now_seconds.saturating_sub(record.deleted_at.to_utc_seconds()) >= retention_seconds {
            continue;
        }
        if live_ids.contains(&record.block_id) {
            return Err(CoreError::NomBase(NomBaseError::at_origin(
                NomBaseErrorCode::DuplicateIdentifier,
            )));
        }
        merged
            .entry(record.block_id.clone())
            .and_modify(|existing| {
                if record.deleted_at > *existing {
                    *existing = record.deleted_at;
                }
            })
            .or_insert(record.deleted_at);
    }
    if merged.len() > MAX_DELETED_RECORDS {
        return Err(CoreError::NomBase(NomBaseError::at_origin(
            NomBaseErrorCode::LimitExceeded,
        )));
    }
    candidate.deleted = merged
        .into_iter()
        .map(|(block_id, deleted_at)| DeletedBlockRecord {
            block_id,
            deleted_at,
        })
        .collect();
    Ok(candidate)
}

/// Reconciles `deleted` tombstones across `previous`, `candidate_blocks`, and `candidate_deleted`
/// enforcing `NOM-SYNC-007` and `NOM-SYNC-008` #5 active tombstone protection.
fn reconcile_tombstones(
    previous: &FileNode,
    candidate_blocks: &[BlockNode],
    candidate_deleted: &[DeletedBlockRecord],
    now_utc: NomUtcTimestamp,
    retention_days: i64,
) -> Result<Vec<DeletedBlockRecord>, CoreError> {
    if candidate_deleted.len() > MAX_DELETED_RECORDS {
        return Err(CoreError::NomBase(NomBaseError::at_origin(
            NomBaseErrorCode::LimitExceeded,
        )));
    }
    let mut live_ids = HashSet::with_capacity(candidate_blocks.len());
    for block in candidate_blocks {
        live_ids.insert(block.id.as_str());
    }

    let retention_seconds = retention_days.saturating_mul(SECONDS_PER_DAY);
    let now_seconds = now_utc.to_utc_seconds();
    let mut tombstones: BTreeMap<String, NomUtcTimestamp> = BTreeMap::new();
    for record in previous.deleted.iter().chain(candidate_deleted.iter()) {
        validate_deleted_record(record)?;
        if now_seconds.saturating_sub(record.deleted_at.to_utc_seconds()) >= retention_seconds {
            continue;
        }
        if live_ids.contains(record.block_id.as_str()) {
            return Err(CoreError::NomBase(NomBaseError::at_origin(
                NomBaseErrorCode::DuplicateIdentifier,
            )));
        }
        tombstones
            .entry(record.block_id.clone())
            .and_modify(|existing| {
                if record.deleted_at > *existing {
                    *existing = record.deleted_at;
                }
            })
            .or_insert(record.deleted_at);
    }

    for previous_block in &previous.entity.blocks {
        if !live_ids.contains(previous_block.id.as_str()) {
            let baseline = previous_block.modified.unwrap_or(previous.entity.modified);
            let deleted_at = advance_monotonic(baseline, now_utc)?;
            tombstones
                .entry(previous_block.id.clone())
                .and_modify(|existing| {
                    if deleted_at > *existing {
                        *existing = deleted_at;
                    }
                })
                .or_insert(deleted_at);
        }
    }

    if tombstones.len() > MAX_DELETED_RECORDS {
        return Err(CoreError::NomBase(NomBaseError::at_origin(
            NomBaseErrorCode::LimitExceeded,
        )));
    }
    Ok(tombstones
        .into_iter()
        .map(|(block_id, deleted_at)| DeletedBlockRecord {
            block_id,
            deleted_at,
        })
        .collect())
}

/// Returns true when `raw_source` contains a `#` comment outside any double-quoted string.
fn source_contains_comment(raw_source: &str) -> bool {
    let mut in_quotes = false;
    let mut escaped = false;
    for byte in raw_source.bytes() {
        if in_quotes {
            if escaped {
                escaped = false;
            } else if byte == b'\\' {
                escaped = true;
            } else if byte == b'"' {
                in_quotes = false;
            }
            continue;
        }
        if byte == b'"' {
            in_quotes = true;
        } else if byte == b'#' {
            return true;
        }
    }
    false
}

/// Updates brace nesting depth after scanning one trimmed line, ignoring braces inside quotes or comments.
fn update_brace_depth_for_line(initial_depth: usize, trimmed_line: &str) -> usize {
    let mut depth = initial_depth;
    let mut in_quotes = false;
    let mut escaped = false;
    for byte in trimmed_line.bytes() {
        if in_quotes {
            if escaped {
                escaped = false;
            } else if byte == b'\\' {
                escaped = true;
            } else if byte == b'"' {
                in_quotes = false;
            }
            continue;
        }
        match byte {
            b'"' => in_quotes = true,
            b'#' => break,
            b'{' => depth = depth.saturating_add(1),
            b'}' => depth = depth.saturating_sub(1),
            _ => {}
        }
    }
    depth
}

/// Validates a tombstone record's `<block_id>` length/syntax and `<deleted_at>` timestamp
/// prior to expiry pruning (`NOM-VAL-002`, `NOM-SYNC-004`).
fn validate_deleted_record(record: &DeletedBlockRecord) -> Result<(), CoreError> {
    if record.block_id.len() > MAX_IDENTIFIER_LENGTH {
        return Err(CoreError::NomBase(NomBaseError::at_origin(
            NomBaseErrorCode::LimitExceeded,
        )));
    }
    if !is_valid_block_id(&record.block_id) {
        return Err(CoreError::NomBase(NomBaseError::at_origin(
            NomBaseErrorCode::InvalidIdentifier,
        )));
    }
    if !record.deleted_at.is_valid() {
        return Err(CoreError::NomBase(NomBaseError::at_origin(
            NomBaseErrorCode::InvalidTimestamp,
        )));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use stratomicon_library::nom_base::{ArgumentToken, EntityNode, FieldNode};

    use super::*;

    fn parse_timestamp(raw: &str) -> NomUtcTimestamp {
        NomUtcTimestamp::parse_strict(raw).expect("valid timestamp fixture")
    }

    fn sample_field(name: &str, value: &str) -> FieldNode {
        FieldNode {
            argument_spans: Vec::new(),
            arguments: vec![ArgumentToken::QuotedString(value.to_owned())],
            name: name.to_owned(),
            span: None,
        }
    }

    fn sample_block(id: &str, directive: &str, value: &str, modified: &str) -> BlockNode {
        BlockNode {
            attributes: BTreeMap::new(),
            children: vec![BlockMember::Field(sample_field("body", value))],
            directive: directive.to_owned(),
            id: id.to_owned(),
            modified: Some(parse_timestamp(modified)),
            span: None,
        }
    }

    fn sample_file() -> FileNode {
        FileNode {
            deleted: Vec::new(),
            entity: EntityNode {
                attributes: BTreeMap::new(),
                blocks: vec![
                    sample_block("b1aBcD", "para", "Alpha", "2026-12-01T10:00:00Z"),
                    sample_block("b2eFgH", "para", "Beta", "2026-12-01T10:00:00Z"),
                ],
                directive: "note_item".to_owned(),
                fields: vec![sample_field("summary", "Initial")],
                id: "4wElC0mE1a".to_owned(),
                modified: parse_timestamp("2026-12-01T10:00:00Z"),
                span: None,
            },
            nom_version: NOM_BASE_VERSION.to_owned(),
        }
    }

    #[test]
    fn reconcile_advances_only_modified_block_and_isolates_entity_timestamp() {
        let previous = sample_file();
        let mut candidate = previous.clone();
        candidate.entity.blocks[1].children =
            vec![BlockMember::Field(sample_field("body", "Beta updated"))];

        // Clock behind previous triggers monotonic +1s advancement (NOM-SYNC-005).
        let reconciled = reconcile_local_save(
            Some(&previous),
            candidate,
            parse_timestamp("2026-12-01T09:00:00Z"),
            DEFAULT_TOMBSTONE_RETENTION_DAYS,
        )
        .expect("reconcile must succeed");

        assert_eq!(
            reconciled.entity.modified,
            parse_timestamp("2026-12-01T10:00:00Z")
        );
        assert_eq!(
            reconciled.entity.blocks[0].modified,
            Some(parse_timestamp("2026-12-01T10:00:00Z"))
        );
        assert_eq!(
            reconciled.entity.blocks[1].modified,
            Some(parse_timestamp("2026-12-01T10:00:01Z"))
        );
    }

    #[test]
    fn reconcile_records_tombstones_protects_active_ids_and_prunes_expired_entries() {
        let mut previous = sample_file();
        previous.deleted.push(DeletedBlockRecord {
            block_id: "oldDel".to_owned(),
            deleted_at: parse_timestamp("2026-10-01T00:00:00Z"),
        });

        // Remove b2eFgH at 2026-12-06 -> records b2eFgH tombstone and prunes oldDel (>30d).
        let mut candidate = previous.clone();
        candidate.entity.blocks.pop();
        let after_delete = reconcile_local_save(
            Some(&previous),
            candidate,
            parse_timestamp("2026-12-06T12:00:00Z"),
            30,
        )
        .expect("delete reconcile must succeed");

        assert_eq!(
            after_delete.entity.modified,
            parse_timestamp("2026-12-06T12:00:00Z")
        );
        assert_eq!(
            after_delete.deleted,
            vec![DeletedBlockRecord {
                block_id: "b2eFgH".to_owned(),
                deleted_at: parse_timestamp("2026-12-06T12:00:00Z"),
            }]
        );

        // Re-adding active tombstoned b2eFgH MUST be rejected (NOM-SYNC-008 #5).
        let mut reused_candidate = after_delete.clone();
        reused_candidate.entity.blocks.push(sample_block(
            "b2eFgH",
            "para",
            "Reused too early",
            "2026-12-06T12:00:00Z",
        ));
        assert!(matches!(
            reconcile_local_save(
                Some(&after_delete),
                reused_candidate.clone(),
                parse_timestamp("2026-12-06T12:05:00Z"),
                30,
            ),
            Err(CoreError::NomBase(error)) if error.code == NomBaseErrorCode::DuplicateIdentifier
        ));

        // After the 30-day retention window expires, the tombstone prunes and ID reuse succeeds.
        let after_expiry = reconcile_local_save(
            Some(&after_delete),
            reused_candidate,
            parse_timestamp("2027-01-06T12:00:00Z"),
            30,
        )
        .expect("post-expiry reconcile must prune expired tombstone and succeed");
        assert_eq!(after_expiry.deleted, Vec::new());
        assert_eq!(
            after_expiry.entity.blocks[1].modified,
            Some(parse_timestamp("2027-01-06T12:00:00Z"))
        );
    }

    #[test]
    fn reconcile_enforces_deleted_at_monotonicity_timestamp_overflow_and_retention_bounds() {
        // NOM-SYNC-007 #3: deleted_at = max(now_utc, block.modified + 1s) under backward clock skew.
        let previous = sample_file();
        let mut deleted_candidate = previous.clone();
        deleted_candidate.entity.blocks.pop();
        let skewed_delete = reconcile_local_save(
            Some(&previous),
            deleted_candidate,
            parse_timestamp("2026-12-01T08:00:00Z"),
            30,
        )
        .expect("skewed deletion must advance deleted_at monotonically");
        assert_eq!(
            skewed_delete.deleted,
            vec![DeletedBlockRecord {
                block_id: "b2eFgH".to_owned(),
                deleted_at: parse_timestamp("2026-12-01T10:00:01Z"),
            }]
        );

        // NOM-SYNC-004: +1s overflow past 9999-12-31T23:59:59Z returns InvalidTimestamp.
        let mut max_time_file = sample_file();
        max_time_file.entity.blocks[1].modified = Some(parse_timestamp("9999-12-31T23:59:59Z"));
        let mut edit_overflow = max_time_file.clone();
        edit_overflow.entity.blocks[1].children =
            vec![BlockMember::Field(sample_field("body", "Overflow edit"))];
        assert!(matches!(
            reconcile_local_save(
                Some(&max_time_file),
                edit_overflow,
                parse_timestamp("9999-12-31T23:59:59Z"),
                30,
            ),
            Err(CoreError::NomBase(error)) if error.code == NomBaseErrorCode::InvalidTimestamp
        ));

        let mut delete_overflow = max_time_file.clone();
        delete_overflow.entity.blocks.pop();
        assert!(matches!(
            reconcile_local_save(
                Some(&max_time_file),
                delete_overflow,
                parse_timestamp("9999-12-31T23:59:59Z"),
                30,
            ),
            Err(CoreError::NomBase(error)) if error.code == NomBaseErrorCode::InvalidTimestamp
        ));

        // NOM-SYNC-007: retention_days outside 1..=3650 fails without clamping.
        for bad_retention in [-5, 0, MAX_TOMBSTONE_RETENTION_DAYS + 1] {
            assert!(
                matches!(
                    reconcile_local_save(
                        Some(&previous),
                        previous.clone(),
                        parse_timestamp("2026-12-06T12:00:00Z"),
                        bad_retention,
                    ),
                    Err(CoreError::ConfigInvalidValue { .. })
                ),
                "expected ConfigInvalidValue for retention_days={bad_retention}"
            );
        }
    }

    #[test]
    fn reconcile_rejects_entity_id_and_directive_mutations() {
        let previous = sample_file();

        let mut bad_id = previous.clone();
        bad_id.entity.id = "9zYxWvUtSr".to_owned();
        assert!(matches!(
            reconcile_local_save(
                Some(&previous),
                bad_id,
                parse_timestamp("2026-12-06T12:00:00Z"),
                30
            ),
            Err(CoreError::EntityIdMismatch)
        ));

        let mut bad_directive = previous.clone();
        bad_directive.entity.directive = "other_item".to_owned();
        assert!(matches!(
            reconcile_local_save(
                Some(&previous),
                bad_directive,
                parse_timestamp("2026-12-06T12:00:00Z"),
                30
            ),
            Err(CoreError::EntityDirectiveMismatch)
        ));
    }

    #[test]
    fn format_nom_base_source_preserves_comments_and_nested_depth_semantics() {
        let source = "\
NOM 1.0.0

# Top comment
custom_rec 4wElC0mE1a 2026-12-06T12:00:00Z {
  # Inline field comment
  label \"Hello {world} # not a comment\"
  card c1 2026-12-06T12:00:00Z {
    nested n1 {
      deep d1 {
        value \"ok\" # trailing comment
      }
    }
  }
}
";
        let formatted = format_nom_base_source(source, 4).expect("format with comments");
        assert!(formatted.contains("# Top comment"));
        assert!(formatted.contains("# trailing comment"));
        assert!(formatted.contains("            deep d1 {"));
        assert_eq!(
            parse_nom_base_str(&formatted).expect("formatted must parse"),
            parse_nom_base_str(source).expect("original must parse")
        );

        let two_space_no_comments = "\
NOM 1.0.0

custom_rec 4wElC0mE1a 2026-12-06T12:00:00Z {
    card c1 2026-12-06T12:00:00Z {
        value \"ok\"
    }
}
";
        let formatted_two =
            format_nom_base_source(two_space_no_comments, 2).expect("2-space format");
        assert!(formatted_two.contains("  card c1 2026-12-06T12:00:00Z {\n    value \"ok\"\n  }"));
    }

    #[test]
    fn reconcile_local_save_rejects_invalid_now_utc_without_pruning_tombstones() {
        let mut previous = sample_file();
        previous.deleted.push(DeletedBlockRecord {
            block_id: "actDel".to_owned(),
            deleted_at: parse_timestamp("2026-12-01T10:05:00Z"),
        });

        let invalid_clocks = [
            NomUtcTimestamp {
                day: 1,
                hour: 0,
                minute: 0,
                month: 1,
                second: 0,
                year: 10_000,
            },
            NomUtcTimestamp {
                day: 1,
                hour: 0,
                minute: 0,
                month: 1,
                second: 0,
                year: 0,
            },
            NomUtcTimestamp {
                day: 30,
                hour: 12,
                minute: 0,
                month: 2,
                second: 0,
                year: 2026,
            },
            NomUtcTimestamp {
                day: 1,
                hour: 24,
                minute: 0,
                month: 1,
                second: 0,
                year: 2026,
            },
        ];

        for invalid_now in invalid_clocks {
            let noop_result = reconcile_local_save(
                Some(&previous),
                previous.clone(),
                invalid_now,
                DEFAULT_TOMBSTONE_RETENTION_DAYS,
            );
            assert!(
                matches!(
                    noop_result,
                    Err(CoreError::NomBase(error))
                        if error.code == NomBaseErrorCode::InvalidTimestamp
                ),
                "expected InvalidTimestamp for invalid now_utc={invalid_now:?} on update"
            );

            let initial_result = reconcile_local_save(
                None,
                previous.clone(),
                invalid_now,
                DEFAULT_TOMBSTONE_RETENTION_DAYS,
            );
            assert!(
                matches!(
                    initial_result,
                    Err(CoreError::NomBase(error))
                        if error.code == NomBaseErrorCode::InvalidTimestamp
                ),
                "expected InvalidTimestamp for invalid now_utc={invalid_now:?} on initial create"
            );
        }
    }

    #[test]
    fn reconcile_local_save_validates_expired_deleted_records_before_pruning() {
        let previous = sample_file();
        let now_utc = parse_timestamp("2026-12-06T12:00:00Z");
        let expired_timestamp = parse_timestamp("2020-01-01T00:00:00Z");

        // 1. Expired invalid block_id syntax -> InvalidIdentifier.
        let mut bad_id_candidate = previous.clone();
        bad_id_candidate.deleted.push(DeletedBlockRecord {
            block_id: "bad id!\0\n".to_owned(),
            deleted_at: expired_timestamp,
        });
        assert!(matches!(
            reconcile_local_save(Some(&previous), bad_id_candidate.clone(), now_utc, 30),
            Err(CoreError::NomBase(error)) if error.code == NomBaseErrorCode::InvalidIdentifier
        ));
        assert!(matches!(
            reconcile_local_save(None, bad_id_candidate, now_utc, 30),
            Err(CoreError::NomBase(error)) if error.code == NomBaseErrorCode::InvalidIdentifier
        ));

        // 2. Expired oversized block_id (> 64 bytes) -> LimitExceeded.
        let mut oversized_id_candidate = previous.clone();
        oversized_id_candidate.deleted.push(DeletedBlockRecord {
            block_id: "a".repeat(65),
            deleted_at: expired_timestamp,
        });
        assert!(matches!(
            reconcile_local_save(Some(&previous), oversized_id_candidate.clone(), now_utc, 30),
            Err(CoreError::NomBase(error)) if error.code == NomBaseErrorCode::LimitExceeded
        ));
        assert!(matches!(
            reconcile_local_save(None, oversized_id_candidate, now_utc, 30),
            Err(CoreError::NomBase(error)) if error.code == NomBaseErrorCode::LimitExceeded
        ));

        // 3. Invalid deleted_at timestamp (year 0 appears expired) -> InvalidTimestamp.
        let mut bad_timestamp_candidate = previous.clone();
        bad_timestamp_candidate.deleted.push(DeletedBlockRecord {
            block_id: "oldDel".to_owned(),
            deleted_at: NomUtcTimestamp {
                day: 0,
                hour: 0,
                minute: 0,
                month: 0,
                second: 0,
                year: 0,
            },
        });
        assert!(matches!(
            reconcile_local_save(Some(&previous), bad_timestamp_candidate.clone(), now_utc, 30),
            Err(CoreError::NomBase(error)) if error.code == NomBaseErrorCode::InvalidTimestamp
        ));
        assert!(matches!(
            reconcile_local_save(None, bad_timestamp_candidate, now_utc, 30),
            Err(CoreError::NomBase(error)) if error.code == NomBaseErrorCode::InvalidTimestamp
        ));
    }

    #[test]
    fn format_lines_preserving_comments_enforces_max_file_bytes_without_amplification() {
        let header = concat!(
            "NOM 1.0.0\n\n",
            "doc 4wElC0mE1a 2026-12-06T12:00:00Z {\n",
            "b1 id1 2026-12-06T12:00:00Z {\n",
            "b2 id2 {\n",
            "b3 id3 {\n",
            "b4 id4 {\n",
            "b5 id5 {\n",
            "b6 id6 {\n",
            "b7 id7 {\n",
        );
        let trailer = "}\n}\n}\n}\n}\n}\n}\n}\n";

        let mut medium_source = String::with_capacity(header.len() + 70_000 * 2 + trailer.len());
        medium_source.push_str(header);
        for _ in 0..70_000 {
            medium_source.push_str("#\n");
        }
        medium_source.push_str(trailer);
        assert!(
            parse_nom_base_str(&medium_source).is_ok(),
            "depth-8 comment fixture must be Layer-1 valid"
        );
        assert!(matches!(
            format_lines_preserving_comments(&medium_source, 8),
            Err(CoreError::NomBase(error)) if error.code == NomBaseErrorCode::LimitExceeded
        ));

        // Near-4 MiB Layer-1-valid comment payload must abort immediately at MAX_FILE_BYTES
        // rather than amplifying to ~138 MiB (~256 MiB capacity).
        let comment_lines = (MAX_FILE_BYTES - header.len() - trailer.len()) / 2;
        let mut max_source = String::with_capacity(MAX_FILE_BYTES);
        max_source.push_str(header);
        for _ in 0..comment_lines {
            max_source.push_str("#\n");
        }
        max_source.push_str(trailer);
        assert!(max_source.len() <= MAX_FILE_BYTES);
        assert!(parse_nom_base_str(&max_source).is_ok());
        assert!(matches!(
            format_nom_base_source(&max_source, 8),
            Err(CoreError::NomBase(error)) if error.code == NomBaseErrorCode::LimitExceeded
        ));
        assert!(matches!(
            format_nom_base_source(&max_source, 4),
            Err(CoreError::NomBase(error)) if error.code == NomBaseErrorCode::LimitExceeded
        ));

        // Trailing blank lines must be dropped lazily without emitting trailing `\n\n`.
        let with_trailing_blanks =
            "NOM 1.0.0\n\n# comment\ndoc 4wElC0mE1a 2026-12-06T12:00:00Z {\n}\n\n\n";
        let formatted = format_lines_preserving_comments(with_trailing_blanks, 4)
            .expect("small source with trailing blanks must succeed");
        assert!(!formatted.ends_with("\n\n"));
        assert!(formatted.ends_with("}\n"));
    }

    #[test]
    fn reconcile_local_save_rejects_unsupported_nom_version() {
        let previous = sample_file();
        let now_utc = parse_timestamp("2026-12-06T12:00:00Z");

        for bad_version in ["", "2.0.0", "invalid"] {
            let mut candidate = previous.clone();
            candidate.nom_version = bad_version.to_owned();
            assert!(
                matches!(
                    reconcile_local_save(Some(&previous), candidate.clone(), now_utc, 30),
                    Err(CoreError::NomBase(error))
                        if error.code == NomBaseErrorCode::UnsupportedVersion
                ),
                "reconcile_local_save(Some) must reject nom_version `{bad_version}`"
            );
            assert!(
                matches!(
                    reconcile_local_save(None, candidate, now_utc, 30),
                    Err(CoreError::NomBase(error))
                        if error.code == NomBaseErrorCode::UnsupportedVersion
                ),
                "reconcile_local_save(None) must reject nom_version `{bad_version}`"
            );
        }
    }

    #[test]
    fn reconcile_local_save_isolates_entity_and_block_header_attribute_timestamps() {
        let previous = sample_file();
        let now_utc = parse_timestamp("2026-12-06T12:00:00Z");

        let mut entity_attr_edit = previous.clone();
        entity_attr_edit
            .entity
            .attributes
            .insert("fixed".to_owned(), "all".to_owned());
        let saved_entity_attr =
            reconcile_local_save(Some(&previous), entity_attr_edit, now_utc, 30)
                .expect("entity header attr edit");
        assert_eq!(saved_entity_attr.entity.modified, now_utc);
        assert_eq!(
            saved_entity_attr.entity.blocks[0].modified,
            previous.entity.blocks[0].modified
        );
        assert_eq!(
            saved_entity_attr.entity.blocks[1].modified,
            previous.entity.blocks[1].modified
        );

        let mut block_attr_edit = previous.clone();
        block_attr_edit.entity.blocks[0]
            .attributes
            .insert("fixed".to_owned(), "top".to_owned());
        let saved_block_attr = reconcile_local_save(Some(&previous), block_attr_edit, now_utc, 30)
            .expect("block header attr edit");
        assert_eq!(saved_block_attr.entity.modified, previous.entity.modified);
        assert_eq!(saved_block_attr.entity.blocks[0].modified, Some(now_utc));
        assert_eq!(
            saved_block_attr.entity.blocks[1].modified,
            previous.entity.blocks[1].modified
        );
    }
}
