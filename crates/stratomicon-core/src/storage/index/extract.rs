// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Single-pass parallel `.nom` file ingestion and pre-extraction into [`PreparedEntityRows`].
//!
//! Runs inside `rayon` worker threads so full [`FileNode`] ASTs are dropped immediately per file
//! and each `QuotedString` argument is inline-scanned once via `extract_plain_text_and_links_into`
//! using reusable per-file scratch buffers without intermediate AST allocations.

use std::borrow::Cow;
use std::io::ErrorKind;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};

use rusqlite::types::Value as SqlValue;
use stratomicon_library::nom_base::model::MAX_FILE_BYTES;
use stratomicon_library::nom_base::{
    parse_nom_base_str, ArgumentToken, BlockMember, BlockNode, EntityNode, FieldNode, FileNode,
};
use stratomicon_library::{
    is_valid_entity_id, parse_node_address, truncate_utf8, PathExclusionSet,
};
use stratomicon_ruleset::{
    validate, ArgSlotRule, BlockRule, BlocksMode, CompiledRegistry, DiagnosticCode,
    DiagnosticSeverity, EntityRule, EntityValidationStatus, FieldRule, PrimitiveType, SubBlockRule,
    ValidationReport, WildcardFieldRule,
};

use crate::error::CoreError;
use crate::fs_util::{read_regular_file_bounded_utf8, FileStatSignature};
use crate::logging::{DeferredLogQueue, LogLevel, LogSubsystem};
use crate::nom::{extract_plain_text_and_links_into, EntityLink, InlineLink, LinkKind};
use crate::revision::Revision;
use crate::runtime::RelativeNomPath;
use crate::storage::files::FileStore;

use super::schema::{
    resolve_contained_vault_nom_file, DiscoveredNomFile, PreparedBlockFieldRow, PreparedBlockRow,
    PreparedDiagnosticRow, PreparedEntityFieldRow, PreparedEntityRows, MAX_FTS_BODY_BYTES,
    MAX_INDEXED_BLOCK_FIELDS_PER_FILE, MAX_INDEXED_ENTITY_FIELDS, MAX_INDEXED_LINKS_PER_FILE,
    MAX_INDEXED_VALUE_BYTES,
};

/// Lock-free atomic skip counters accumulated across parallel `.nom` extraction workers.
#[derive(Default)]
pub(super) struct ExtractSkipCounts {
    corrupt: AtomicUsize,
    io_error: AtomicUsize,
    oversized: AtomicUsize,
}

impl ExtractSkipCounts {
    /// Emits a single coalesced `Warn` diagnostic when one or more `.nom` files were skipped.
    pub(super) fn log_skipped_summary(&self, log_queue: Option<&DeferredLogQueue>) {
        let corrupt = self.corrupt.load(Ordering::Relaxed);
        let io_error = self.io_error.load(Ordering::Relaxed);
        let oversized = self.oversized.load(Ordering::Relaxed);
        let skipped_total = corrupt.saturating_add(io_error).saturating_add(oversized);
        if skipped_total == 0 {
            return;
        }
        if let Some(queue) = log_queue {
            queue.record_lazy(
                LogLevel::Warn,
                LogSubsystem::Index,
                "index.extract.skipped_files",
                Some("Skipped unreadable, oversized, or Layer-1-corrupt .nom files during index extraction."),
                |fields| {
                    fields.insert("corrupt".to_owned(), corrupt.to_string());
                    fields.insert("io_error".to_owned(), io_error.to_string());
                    fields.insert("oversized".to_owned(), oversized.to_string());
                    fields.insert("skipped_total".to_owned(), skipped_total.to_string());
                },
            );
        }
    }

    /// Returns the total count of skipped `.nom` files recorded so far.
    #[cfg(test)]
    fn total(&self) -> usize {
        self.corrupt
            .load(Ordering::Relaxed)
            .saturating_add(self.io_error.load(Ordering::Relaxed))
            .saturating_add(self.oversized.load(Ordering::Relaxed))
    }
}

/// Borrowed schema context active on an entity, block, or sub-block during single-pass extraction.
#[derive(Clone, Copy)]
enum ActiveRuleContext<'a> {
    Block(&'a BlockRule),
    Entity(&'a EntityRule),
    SubBlock(&'a SubBlockRule),
}

impl<'a> ActiveRuleContext<'a> {
    /// Resolves the active argument slot rule for `(field_name, argument_index)` if governed by a rule.
    fn arg_slot(self, field_name: &str, argument_index: usize) -> Option<&'a ArgSlotRule> {
        match self {
            Self::Entity(rule) => resolve_slot(
                rule.field_by_name(field_name),
                rule.any_field(),
                argument_index,
            ),
            Self::Block(rule) => resolve_slot(
                rule.field_by_name(field_name),
                rule.any_field(),
                argument_index,
            ),
            Self::SubBlock(rule) => resolve_slot(
                rule.field_by_name(field_name),
                rule.any_field(),
                argument_index,
            ),
        }
    }

    /// Returns true when active Top-Level `block_rule`s for the enclosing Entity may embed as direct children.
    const fn embed_blocks(self) -> bool {
        match self {
            Self::Entity(_) => false,
            Self::Block(rule) => rule.embed_blocks(),
            Self::SubBlock(rule) => rule.embed_blocks(),
        }
    }

    /// Resolves the active child [`ActiveRuleContext`] and `embed_depth` for `child_directive`,
    /// preferring explicit/wildcard `sub_block_rule`s and falling back to active Top-Level
    /// `block_rule`s when `embed_blocks` is enabled at `embed_depth == 0`.
    fn resolve_child_context(
        self,
        parent: &FlattenedBlock<'a>,
        embed_context: ChildEmbedContext<'a>,
        child_directive: &str,
    ) -> Option<(Self, usize)> {
        if let Some(sub_rule) =
            self.resolve_child_sub_block(embed_context.registry, child_directive)
        {
            return Some((Self::SubBlock(sub_rule), parent.embed_depth));
        }
        if !self.embed_blocks()
            || parent.embed_depth > 0
            || child_directive == parent.block.directive
            || child_directive == parent.enclosing_top_directive
        {
            return None;
        }
        let allow_wildcard = embed_context
            .entity_rule
            .is_none_or(|rule| rule.blocks_mode() == BlocksMode::Open);
        resolve_top_block_rule(
            embed_context.registry,
            embed_context.entity_rule,
            embed_context.entity_directive,
            child_directive,
            allow_wildcard,
        )
        .map(|block_rule| {
            (
                Self::Block(block_rule),
                parent.embed_depth.saturating_add(1),
            )
        })
    }

    /// Resolves the active child [`SubBlockRule`] for `child_directive`, if governed by a rule.
    fn resolve_child_sub_block(
        self,
        registry: &'a CompiledRegistry,
        child_directive: &str,
    ) -> Option<&'a SubBlockRule> {
        match self {
            Self::Entity(_) => None,
            Self::Block(rule) => {
                let allow_wildcard = rule.sub_blocks_mode() == BlocksMode::Open;
                if !allow_wildcard && !rule.allows_sub_block(child_directive) {
                    return None;
                }
                registry.resolve_sub_block_rule(
                    rule.namespace(),
                    rule.directive(),
                    child_directive,
                    allow_wildcard,
                )
            }
            Self::SubBlock(rule) => {
                let allow_wildcard = rule.sub_blocks_mode() == BlocksMode::Open;
                if !allow_wildcard && !rule.allows_sub_block(child_directive) {
                    return None;
                }
                registry.resolve_sub_block_rule(
                    rule.namespace(),
                    rule.directive(),
                    child_directive,
                    allow_wildcard,
                )
            }
        }
    }
}

/// Entity-scoped registry context passed when resolving embedded Top-Level `block_rule`s.
#[derive(Clone, Copy)]
struct ChildEmbedContext<'a> {
    entity_directive: &'a str,
    entity_rule: Option<&'a EntityRule>,
    registry: &'a CompiledRegistry,
}

/// Mutable accumulators populated while extracting one flattened block's fields, links, and FTS text.
struct BlockExtractionSink<'a> {
    block_fields: &'a mut Vec<PreparedBlockFieldRow>,
    block_index: usize,
    fts_buffer: &'a mut String,
    links: &'a mut Vec<EntityLink>,
    plain_buffer: &'a mut String,
    scratch: &'a mut InlineScratch,
}

/// Mutable accumulators populated while extracting direct entity fields, links, and FTS text.
struct EntityExtractionSink<'a> {
    entity_fields: &'a mut Vec<PreparedEntityFieldRow>,
    fts_buffer: &'a mut String,
    links: &'a mut Vec<EntityLink>,
    scratch: &'a mut InlineScratch,
}

/// Reusable per-file inline extraction buffers avoiding per-field `String` and `Vec` allocations.
struct InlineScratch {
    links: Vec<InlineLink>,
    plain: String,
}

impl InlineScratch {
    /// Initializes empty reusable inline scratch buffers.
    const fn new() -> Self {
        Self {
            links: Vec::new(),
            plain: String::new(),
        }
    }
}

/// Flattened block item paired with its resolved optional ruleset context for single-pass indexing.
struct FlattenedBlock<'a> {
    block: &'a BlockNode,
    block_path: String,
    embed_depth: usize,
    enclosing_top_directive: &'a str,
    parent_path: Option<String>,
    position: usize,
    rule_context: Option<ActiveRuleContext<'a>>,
}

/// Returns true when `other_path` resolves to a distinct live contained regular `.nom` file
/// whose parsed entity ID matches `expected_entity_id`.
pub(super) fn contained_nom_file_has_entity_id(
    canonical_root: &Path,
    vault_root: &Path,
    other_path: &RelativeNomPath,
    current_absolute: &Path,
    expected_entity_id: &str,
) -> bool {
    let Ok(Some((other_absolute, _, _))) =
        resolve_contained_vault_nom_file(canonical_root, vault_root, other_path)
    else {
        return false;
    };
    if FileStore::is_same_physical_file(&other_absolute, current_absolute) {
        return false;
    }
    let Ok(other_raw) =
        read_regular_file_bounded_utf8(&other_absolute, MAX_FILE_BYTES, |length, max_length| {
            CoreError::NomFileTooLarge { length, max_length }
        })
    else {
        return false;
    };
    parse_nom_base_str(&other_raw)
        .is_ok_and(|other_file| other_file.entity.id == expected_entity_id)
}

/// Reads, Layer-1-parses, and pre-extracts one `.nom` file for parallel indexing, skipping
/// oversized, symlinked, or Layer-1-corrupt files without aborting vault scans and recording
/// aggregated skip counts when supplied.
pub(super) fn parse_and_prepare_nom_file_for_index(
    entry: &DiscoveredNomFile,
    registry: &CompiledRegistry,
    skip_counts: Option<&ExtractSkipCounts>,
) -> Option<PreparedEntityRows> {
    let raw_nom = match read_regular_file_bounded_utf8(
        &entry.absolute_path,
        MAX_FILE_BYTES,
        |length, max_length| CoreError::NomFileTooLarge { length, max_length },
    ) {
        Ok(content) => content,
        Err(CoreError::NomFileTooLarge { .. }) => {
            if let Some(counts) = skip_counts {
                counts.oversized.fetch_add(1, Ordering::Relaxed);
            }
            return None;
        }
        Err(_) => {
            if let Some(counts) = skip_counts {
                counts.io_error.fetch_add(1, Ordering::Relaxed);
            }
            return None;
        }
    };
    let Ok(file) = parse_nom_base_str(&raw_nom) else {
        if let Some(counts) = skip_counts {
            counts.corrupt.fetch_add(1, Ordering::Relaxed);
        }
        return None;
    };
    let revision = Revision::from_bytes(raw_nom.as_bytes()).into_string();
    Some(prepare_entity_rows(
        &entry.relative_path,
        &file,
        registry,
        entry.stat,
        &revision,
    ))
}

/// Resolves, containment-verifies, parses, and pre-extracts one discovered `.nom` file during
/// folder relocation reconciliation, returning `Ok(None)` for missing, excluded, symlinked,
/// oversized, invalid UTF-8, or Layer-1-corrupt files so one broken sibling never aborts the batch.
pub(super) fn prepare_repaired_nom_entry(
    canonical_root: &Path,
    vault_root: &Path,
    exclusions: &PathExclusionSet,
    entry: &DiscoveredNomFile,
    registry: &CompiledRegistry,
) -> Result<Option<(PathBuf, PreparedEntityRows)>, CoreError> {
    if exclusions.is_file_excluded(entry.relative_path.as_str()) {
        return Ok(None);
    }
    let (absolute_path, resolved_relative_path, metadata) =
        match resolve_contained_vault_nom_file(canonical_root, vault_root, &entry.relative_path) {
            Ok(Some(resolved)) => resolved,
            Ok(None) | Err(CoreError::InvalidRelativeVaultPath) => return Ok(None),
            Err(error) => return Err(error),
        };
    if exclusions.is_file_excluded(resolved_relative_path.as_str()) {
        return Ok(None);
    }
    let raw_nom = match read_regular_file_bounded_utf8(
        &absolute_path,
        MAX_FILE_BYTES,
        |length, max_length| CoreError::NomFileTooLarge { length, max_length },
    ) {
        Ok(content) => content,
        Err(CoreError::Io(error))
            if matches!(
                error.kind(),
                ErrorKind::NotFound | ErrorKind::InvalidInput | ErrorKind::InvalidData
            ) =>
        {
            return Ok(None);
        }
        Err(CoreError::NomFileTooLarge { .. }) => return Ok(None),
        Err(error) => return Err(error),
    };
    let Ok(file) = parse_nom_base_str(&raw_nom) else {
        return Ok(None);
    };
    let stat = FileStatSignature::from_metadata(&metadata);
    let revision = Revision::from_bytes(raw_nom.as_bytes());
    let prepared = prepare_entity_rows(
        &resolved_relative_path,
        &file,
        registry,
        stat,
        revision.as_str(),
    );
    Ok(Some((absolute_path, prepared)))
}

/// Pre-extracts all bounded `SQLite` rows (`entities`, `entity_fields`, `blocks`, `block_fields`,
/// `links`, and `entity_diagnostics`) from `file` in a single pass, inline-scanning each `QuotedString` once.
pub(crate) fn prepare_entity_rows(
    relative_path: &RelativeNomPath,
    file: &FileNode,
    registry: &CompiledRegistry,
    stat: FileStatSignature,
    revision: &str,
) -> PreparedEntityRows {
    prepare_entity_rows_with_validation(relative_path, file, registry, stat, revision, None)
}

/// Pre-extracts all bounded `SQLite` rows from `file` in a single pass, reusing a caller-supplied
/// Layer 2 [`ValidationReport`] when already computed during mutation preparation.
pub(super) fn prepare_entity_rows_with_validation(
    relative_path: &RelativeNomPath,
    file: &FileNode,
    registry: &CompiledRegistry,
    stat: FileStatSignature,
    revision: &str,
    precomputed_validation: Option<&ValidationReport>,
) -> PreparedEntityRows {
    let entity = &file.entity;
    let entity_rule = if registry.is_empty() {
        None
    } else {
        registry.entity_rule(&entity.directive)
    };
    let entity_context = entity_rule.map(ActiveRuleContext::Entity);

    let mut entity_fields = Vec::with_capacity(entity.fields.len().min(MAX_INDEXED_ENTITY_FIELDS));
    let mut links = Vec::new();
    let mut fts_body_lower = if entity.blocks.is_empty() {
        String::new()
    } else {
        String::with_capacity(256)
    };
    let mut scratch = InlineScratch::new();
    {
        let mut entity_sink = EntityExtractionSink {
            entity_fields: &mut entity_fields,
            fts_buffer: &mut fts_body_lower,
            links: &mut links,
            scratch: &mut scratch,
        };
        for (field_index, field) in entity.fields.iter().enumerate() {
            extract_direct_entity_field(field_index, field, entity_context, &mut entity_sink);
        }
    }

    let flattened = flatten_entity_blocks_with_rules(entity, entity_rule, registry);
    let mut blocks = Vec::with_capacity(flattened.len());
    let mut block_fields =
        Vec::with_capacity(flattened.len().min(MAX_INDEXED_BLOCK_FIELDS_PER_FILE));
    for (block_index, item) in flattened.into_iter().enumerate() {
        let block_row = extract_flattened_block(
            block_index,
            item,
            &mut block_fields,
            &mut links,
            &mut fts_body_lower,
            &mut scratch,
        );
        blocks.push(block_row);
    }

    let validation: Option<Cow<'_, ValidationReport>> = match precomputed_validation {
        Some(existing) => Some(Cow::Borrowed(existing)),
        None if entity.directive == "ruleset" || entity_rule.is_none() => None,
        None => Some(Cow::Owned(validate(file, registry))),
    };
    let validation_status = match validation.as_deref() {
        Some(report) => match report.entity_status {
            EntityValidationStatus::Matched { .. } => "matched",
            EntityValidationStatus::MetaRuleset => "meta_ruleset",
            EntityValidationStatus::UnrecognizedEntity => "unrecognized_entity",
        },
        None if entity.directive == "ruleset" => "meta_ruleset",
        None => "unrecognized_entity",
    };
    let mut error_count: usize = 0;
    let mut warning_count: usize = 0;
    let mut has_missing_required_fields = false;
    let mut diagnostics = Vec::with_capacity(
        validation
            .as_deref()
            .map_or(0, |report| report.diagnostics.len()),
    );
    if let Some(report) = validation.as_deref() {
        for (diag_index, diagnostic) in report.diagnostics.iter().enumerate() {
            let severity = match diagnostic.severity {
                DiagnosticSeverity::Error => {
                    error_count = error_count.saturating_add(1);
                    "error"
                }
                DiagnosticSeverity::Warning => {
                    warning_count = warning_count.saturating_add(1);
                    "warning"
                }
            };
            if diagnostic.code == DiagnosticCode::MissingRequiredField {
                has_missing_required_fields = true;
            }
            diagnostics.push(PreparedDiagnosticRow {
                address: diagnostic.address.clone(),
                code: diagnostic.code.as_str(),
                diagnostic_index: i64::try_from(diag_index).unwrap_or(i64::MAX),
                field_name: diagnostic.field_name.clone(),
                line: i64::try_from(diagnostic.line).unwrap_or(i64::MAX),
                message: truncate_utf8(&diagnostic.message, MAX_INDEXED_VALUE_BYTES).to_owned(),
                severity,
                top_block_id: extract_top_block_id(&diagnostic.address),
            });
        }
    }
    let has_validation_errors = validation
        .as_deref()
        .is_some_and(ValidationReport::has_errors);

    let relative_path_owned = relative_path.as_str().to_owned();
    let relative_path_lower = relative_path_owned.to_lowercase();
    PreparedEntityRows {
        block_count: i64::try_from(entity.blocks.len()).unwrap_or(i64::MAX),
        block_fields,
        blocks,
        diagnostics,
        directive: entity.directive.clone(),
        entity_fields,
        fts_body_lower,
        has_missing_required_fields,
        has_validation_errors,
        id: entity.id.clone(),
        links,
        modified: entity.modified.to_string(),
        relative_path: relative_path_owned,
        relative_path_lower,
        revision: revision.to_owned(),
        stat,
        title_plain: relative_path.title().to_owned(),
        validation_error_count: i64::try_from(error_count).unwrap_or(i64::MAX),
        validation_status,
        validation_warning_count: i64::try_from(warning_count).unwrap_or(i64::MAX),
    }
}

/// Appends one bounded lowercased fragment to `fts_buffer` separated by a newline so distinct
/// fields or blocks never match across boundaries in trigram `FTS5` search.
///
/// Uses a zero-allocation byte fast-path when `trimmed` is pure ASCII.
fn append_fts_fragment(fts_buffer: &mut String, fragment: &str) {
    let trimmed = fragment.trim();
    if trimmed.is_empty() || fts_buffer.len() >= MAX_FTS_BODY_BYTES {
        return;
    }
    if !fts_buffer.is_empty() {
        if fts_buffer.len().saturating_add(1) >= MAX_FTS_BODY_BYTES {
            return;
        }
        fts_buffer.push('\n');
    }
    let remaining = MAX_FTS_BODY_BYTES.saturating_sub(fts_buffer.len());
    if trimmed.is_ascii() {
        let len = trimmed.len().min(remaining);
        fts_buffer.reserve(len);
        for &byte in &trimmed.as_bytes()[..len] {
            fts_buffer.push(char::from(byte.to_ascii_lowercase()));
        }
    } else {
        let lowered = trimmed.to_lowercase();
        fts_buffer.push_str(truncate_utf8(&lowered, remaining));
    }
}

/// Appends one trimmed plain-text fragment to `plain_buffer` separated by a single ASCII space,
/// capping early at [`MAX_INDEXED_VALUE_BYTES`] so long blocks never allocate megabytes only to truncate.
fn append_plain_fragment(plain_buffer: &mut String, fragment: &str) {
    let trimmed = fragment.trim();
    if trimmed.is_empty() || plain_buffer.len() >= MAX_INDEXED_VALUE_BYTES {
        return;
    }
    if !plain_buffer.is_empty() {
        if plain_buffer.len().saturating_add(1) >= MAX_INDEXED_VALUE_BYTES {
            return;
        }
        plain_buffer.push(' ');
    }
    let remaining = MAX_INDEXED_VALUE_BYTES.saturating_sub(plain_buffer.len());
    plain_buffer.push_str(truncate_utf8(trimmed, remaining));
}

/// Extracts bounded block-field rows, plain text, links, and single-copy untruncated FTS text
/// for one direct [`FieldNode`] of a block.
fn extract_block_field(
    item: &FlattenedBlock<'_>,
    field_index: usize,
    field: &FieldNode,
    sink: &mut BlockExtractionSink<'_>,
) {
    append_fts_fragment(sink.fts_buffer, &field.name);
    for (argument_index, token) in field.arguments.iter().enumerate() {
        extract_block_field_argument(item, field_index, &field.name, argument_index, token, sink);
    }
}

/// Projects one positional argument token of a block field into plain text, a bounded row, links,
/// and untruncated FTS body text (bounded globally by `MAX_FTS_BODY_BYTES`).
fn extract_block_field_argument(
    item: &FlattenedBlock<'_>,
    field_index: usize,
    field_name: &str,
    argument_index: usize,
    token: &ArgumentToken,
    sink: &mut BlockExtractionSink<'_>,
) {
    let field_index_i64 = i64::try_from(field_index).unwrap_or(i64::MAX);
    let argument_index_i64 = i64::try_from(argument_index).unwrap_or(i64::MAX);
    let record_row = sink.block_fields.len() < MAX_INDEXED_BLOCK_FIELDS_PER_FILE;
    match token {
        ArgumentToken::BareWord(raw) => {
            append_plain_fragment(sink.plain_buffer, raw);
            append_fts_fragment(sink.fts_buffer, raw);
            if record_row {
                let capped = truncate_utf8(raw, MAX_INDEXED_VALUE_BYTES).to_owned();
                let (value_num, value_bool) = parse_bare_word_typed_values(raw);
                sink.block_fields.push(PreparedBlockFieldRow {
                    argument_index: argument_index_i64,
                    block_index: sink.block_index,
                    field_index: field_index_i64,
                    field_name: field_name.to_owned(),
                    token_kind: "bare",
                    value_bool,
                    value_num,
                    value_plain: None,
                    value_raw: capped,
                });
            }
            maybe_push_field_ref_link(
                raw,
                Some(&item.block_path),
                field_name,
                argument_index,
                item.rule_context,
                sink.links,
            );
        }
        ArgumentToken::QuotedString(text) => {
            extract_quoted_plain_and_links_into(
                text,
                Some(&item.block_path),
                field_name,
                sink.scratch,
                sink.links,
            );
            append_plain_fragment(sink.plain_buffer, &sink.scratch.plain);
            append_fts_fragment(sink.fts_buffer, &sink.scratch.plain);
            if record_row {
                let capped_raw = truncate_utf8(text, MAX_INDEXED_VALUE_BYTES);
                let capped_plain = truncate_utf8(&sink.scratch.plain, MAX_INDEXED_VALUE_BYTES);
                let value_plain = (capped_plain != capped_raw).then(|| capped_plain.to_owned());
                sink.block_fields.push(PreparedBlockFieldRow {
                    argument_index: argument_index_i64,
                    block_index: sink.block_index,
                    field_index: field_index_i64,
                    field_name: field_name.to_owned(),
                    token_kind: "quoted",
                    value_bool: None,
                    value_num: SqlValue::Null,
                    value_plain,
                    value_raw: capped_raw.to_owned(),
                });
            }
        }
    }
}

/// Extracts bounded `entity_fields` rows, links, and untruncated FTS text for one direct Entity [`FieldNode`].
fn extract_direct_entity_field(
    field_index: usize,
    field: &FieldNode,
    entity_context: Option<ActiveRuleContext<'_>>,
    sink: &mut EntityExtractionSink<'_>,
) {
    for (argument_index, token) in field.arguments.iter().enumerate() {
        extract_direct_entity_field_argument(
            field_index,
            &field.name,
            argument_index,
            token,
            entity_context,
            sink,
        );
    }
}

/// Projects one positional argument token of a direct Entity field into a bounded row, links, and FTS text.
fn extract_direct_entity_field_argument(
    field_index: usize,
    field_name: &str,
    argument_index: usize,
    token: &ArgumentToken,
    entity_context: Option<ActiveRuleContext<'_>>,
    sink: &mut EntityExtractionSink<'_>,
) {
    let record_field_rows = field_index < MAX_INDEXED_ENTITY_FIELDS;
    let field_index_i64 = i64::try_from(field_index).unwrap_or(i64::MAX);
    let argument_index_i64 = i64::try_from(argument_index).unwrap_or(i64::MAX);
    match token {
        ArgumentToken::BareWord(raw) => {
            append_fts_fragment(sink.fts_buffer, raw);
            if record_field_rows {
                let capped = truncate_utf8(raw, MAX_INDEXED_VALUE_BYTES).to_owned();
                let (value_num, value_bool) = parse_bare_word_typed_values(raw);
                sink.entity_fields.push(PreparedEntityFieldRow {
                    argument_index: argument_index_i64,
                    field_index: field_index_i64,
                    field_name: field_name.to_owned(),
                    token_kind: "bare",
                    value_bool,
                    value_num,
                    value_plain: None,
                    value_raw: capped,
                });
            }
            maybe_push_field_ref_link(
                raw,
                None,
                field_name,
                argument_index,
                entity_context,
                sink.links,
            );
        }
        ArgumentToken::QuotedString(text) => {
            extract_quoted_plain_and_links_into(text, None, field_name, sink.scratch, sink.links);
            append_fts_fragment(sink.fts_buffer, &sink.scratch.plain);
            if record_field_rows {
                let capped_raw = truncate_utf8(text, MAX_INDEXED_VALUE_BYTES);
                let capped_plain = truncate_utf8(&sink.scratch.plain, MAX_INDEXED_VALUE_BYTES);
                let value_plain = (capped_plain != capped_raw).then(|| capped_plain.to_owned());
                sink.entity_fields.push(PreparedEntityFieldRow {
                    argument_index: argument_index_i64,
                    field_index: field_index_i64,
                    field_name: field_name.to_owned(),
                    token_kind: "quoted",
                    value_bool: None,
                    value_num: SqlValue::Null,
                    value_plain,
                    value_raw: capped_raw.to_owned(),
                });
            }
        }
    }
}

/// Projects one flattened block node into its [`PreparedBlockRow`], block fields, links, and FTS text.
fn extract_flattened_block(
    block_index: usize,
    item: FlattenedBlock<'_>,
    block_fields: &mut Vec<PreparedBlockFieldRow>,
    links: &mut Vec<EntityLink>,
    fts_buffer: &mut String,
    scratch: &mut InlineScratch,
) -> PreparedBlockRow {
    let mut plain_buffer = String::new();
    {
        let mut sink = BlockExtractionSink {
            block_fields,
            block_index,
            fts_buffer,
            links,
            plain_buffer: &mut plain_buffer,
            scratch,
        };
        let mut field_index: usize = 0;
        for member in &item.block.children {
            if let BlockMember::Field(field) = member {
                extract_block_field(&item, field_index, field, &mut sink);
                field_index = field_index.saturating_add(1);
            }
        }
    }
    let modified = item.block.modified.map(|timestamp| timestamp.to_string());
    PreparedBlockRow {
        block_id: item.block.id.clone(),
        block_path: item.block_path,
        directive: item.block.directive.clone(),
        modified,
        parent_path: item.parent_path,
        plain_text: plain_buffer,
        position: i64::try_from(item.position).unwrap_or(i64::MAX),
    }
}

/// Inline-scans `text` once into `scratch` without intermediate AST allocation and appends
/// bounded `Inline` links into `links`.
fn extract_quoted_plain_and_links_into(
    text: &str,
    source_block_path: Option<&str>,
    source_field: &str,
    scratch: &mut InlineScratch,
    links: &mut Vec<EntityLink>,
) {
    scratch.plain.clear();
    scratch.links.clear();
    extract_plain_text_and_links_into(text, &mut scratch.plain, &mut scratch.links);
    for link in scratch.links.drain(..) {
        if links.len() >= MAX_INDEXED_LINKS_PER_FILE {
            break;
        }
        links.push(EntityLink {
            label: link.label,
            link_kind: LinkKind::Inline,
            source_block_path: source_block_path.map(str::to_owned),
            source_field: source_field.to_owned(),
            target_block_path: link.target_block_path,
            target_entity_id: link.target_entity_id,
        });
    }
}

/// Flattens Top-Level Blocks and Nested Sub-Blocks iteratively in declaration order alongside their
/// resolved ruleset contexts without nested loops or repeated homogeneous ruleset map lookups.
fn flatten_entity_blocks_with_rules<'a>(
    entity: &'a EntityNode,
    entity_rule: Option<&'a EntityRule>,
    registry: &'a CompiledRegistry,
) -> Vec<FlattenedBlock<'a>> {
    let has_rules = !registry.is_empty();
    let allow_wildcard_blocks =
        entity_rule.is_none_or(|rule| rule.blocks_mode() == BlocksMode::Open);
    let mut flattened = Vec::with_capacity(entity.blocks.len());
    let mut stack: Vec<FlattenedBlock<'a>> = Vec::with_capacity(entity.blocks.len());
    let mut last_top_rule: Option<(&str, Option<&'a BlockRule>)> = None;

    for (position, block) in entity.blocks.iter().enumerate().rev() {
        let block_rule = if !has_rules {
            None
        } else if let Some((cached_directive, cached_rule)) = last_top_rule {
            if cached_directive == block.directive.as_str() {
                cached_rule
            } else {
                let resolved = resolve_top_block_rule(
                    registry,
                    entity_rule,
                    &entity.directive,
                    &block.directive,
                    allow_wildcard_blocks,
                );
                last_top_rule = Some((block.directive.as_str(), resolved));
                resolved
            }
        } else {
            let resolved = resolve_top_block_rule(
                registry,
                entity_rule,
                &entity.directive,
                &block.directive,
                allow_wildcard_blocks,
            );
            last_top_rule = Some((block.directive.as_str(), resolved));
            resolved
        };
        stack.push(FlattenedBlock {
            block,
            block_path: block.id.clone(),
            embed_depth: 0,
            enclosing_top_directive: block.directive.as_str(),
            parent_path: None,
            position,
            rule_context: block_rule.map(ActiveRuleContext::Block),
        });
    }

    let embed_context = ChildEmbedContext {
        entity_directive: &entity.directive,
        entity_rule,
        registry,
    };
    while let Some(item) = stack.pop() {
        push_child_sub_blocks(&item, embed_context, &mut stack);
        flattened.push(item);
    }
    flattened
}

/// Appends one `FieldRef` link when `context` types `(source_field, argument_index)` as an
/// `entity_id` or `node_address` and `raw` satisfies the target grammar.
fn maybe_push_field_ref_link(
    raw: &str,
    source_block_path: Option<&str>,
    source_field: &str,
    argument_index: usize,
    context: Option<ActiveRuleContext<'_>>,
    links: &mut Vec<EntityLink>,
) {
    if links.len() >= MAX_INDEXED_LINKS_PER_FILE {
        return;
    }
    // Both `EntityId` and `NodeAddress` require a 10-character Base62 leading entity ID segment.
    let leading_segment = raw.split(':').next().unwrap_or("");
    if !is_valid_entity_id(leading_segment) {
        return;
    }
    let Some(slot) = context.and_then(|active| active.arg_slot(source_field, argument_index))
    else {
        return;
    };
    match slot.primitive_type() {
        PrimitiveType::EntityId if is_valid_entity_id(raw) => {
            links.push(EntityLink {
                label: None,
                link_kind: LinkKind::FieldRef,
                source_block_path: source_block_path.map(str::to_owned),
                source_field: source_field.to_owned(),
                target_block_path: None,
                target_entity_id: raw.to_owned(),
            });
        }
        PrimitiveType::NodeAddress => {
            let Ok(segments) = parse_node_address(raw) else {
                return;
            };
            let Some(&entity_id) = segments.first() else {
                return;
            };
            let target_block_path = (segments.len() > 1).then(|| segments[1..].join(":"));
            links.push(EntityLink {
                label: None,
                link_kind: LinkKind::FieldRef,
                source_block_path: source_block_path.map(str::to_owned),
                source_field: source_field.to_owned(),
                target_block_path,
                target_entity_id: entity_id.to_owned(),
            });
        }
        _ => {}
    }
}

/// Pushes direct Nested Sub-Blocks of `parent_item` onto `stack` in reverse declaration order.
fn push_child_sub_blocks<'a>(
    parent_item: &FlattenedBlock<'a>,
    embed_context: ChildEmbedContext<'a>,
    stack: &mut Vec<FlattenedBlock<'a>>,
) {
    let mut child_sub_blocks: Vec<FlattenedBlock<'a>> = Vec::new();
    let mut child_position: usize = 0;
    let mut last_child_resolution: Option<(&str, Option<(ActiveRuleContext<'a>, usize)>)> = None;
    for member in &parent_item.block.children {
        if let BlockMember::SubBlock(sub_block) = member {
            let sub_path = format!("{}:{}", parent_item.block_path, sub_block.id);
            let resolved_child = parent_item.rule_context.and_then(|context| {
                if let Some((cached_directive, cached_resolution)) = last_child_resolution {
                    if cached_directive == sub_block.directive.as_str() {
                        return cached_resolution;
                    }
                }
                let resolved =
                    context.resolve_child_context(parent_item, embed_context, &sub_block.directive);
                last_child_resolution = Some((sub_block.directive.as_str(), resolved));
                resolved
            });
            let (child_context, child_embed_depth) = match resolved_child {
                Some((context, next_embed_depth)) => (Some(context), next_embed_depth),
                None => (None, parent_item.embed_depth),
            };
            child_sub_blocks.push(FlattenedBlock {
                block: sub_block,
                block_path: sub_path,
                embed_depth: child_embed_depth,
                enclosing_top_directive: parent_item.enclosing_top_directive,
                parent_path: Some(parent_item.block_path.clone()),
                position: child_position,
                rule_context: child_context,
            });
            child_position += 1;
        }
    }
    for child in child_sub_blocks.into_iter().rev() {
        stack.push(child);
    }
}

/// Extracts the Top-Level `<block_id>` segment from a canonical `NOM-ADDR-001` address, if present.
fn extract_top_block_id(address: &str) -> Option<String> {
    let mut segments = address.split(':');
    let _entity_id = segments.next()?;
    segments
        .next()
        .filter(|segment| !segment.is_empty())
        .map(str::to_owned)
}

/// Extracts optional exact numeric (`INTEGER`/`REAL`) and boolean (`0`/`1`) representations
/// for a `NOM Base 1.0.0` `BareWord` scalar without altering quoted strings.
fn parse_bare_word_typed_values(raw: &str) -> (SqlValue, Option<i64>) {
    if raw == "true" {
        return (SqlValue::Null, Some(1));
    }
    if raw == "false" {
        return (SqlValue::Null, Some(0));
    }
    if let Ok(integer) = raw.parse::<i64>() {
        return (SqlValue::Integer(integer), None);
    }
    if let Ok(float_value) = raw.parse::<f64>() {
        if float_value.is_finite() {
            return (SqlValue::Real(float_value), None);
        }
    }
    (SqlValue::Null, None)
}

/// Resolves the positional or variadic [`ArgSlotRule`] from a named [`FieldRule`] or fallback [`WildcardFieldRule`].
fn resolve_slot<'a>(
    named: Option<&'a FieldRule>,
    wildcard: Option<&'a WildcardFieldRule>,
    argument_index: usize,
) -> Option<&'a ArgSlotRule> {
    if let Some(rule) = named {
        return rule
            .fixed_args()
            .get(argument_index)
            .or_else(|| rule.rest_arg());
    }
    let any = wildcard?;
    any.fixed_args()
        .get(argument_index)
        .or_else(|| any.rest_arg())
}

/// Resolves the active [`BlockRule`] for one Top-Level Block respecting closed entity allow-lists.
fn resolve_top_block_rule<'a>(
    registry: &'a CompiledRegistry,
    entity_rule: Option<&'a EntityRule>,
    entity_directive: &str,
    block_directive: &str,
    allow_wildcard: bool,
) -> Option<&'a BlockRule> {
    if !allow_wildcard && entity_rule.is_some_and(|rule| !rule.allows_block(block_directive)) {
        return None;
    }
    registry.resolve_block_rule(entity_directive, block_directive, allow_wildcard)
}

#[cfg(test)]
mod tests {
    use stratomicon_library::nom_base::parse_nom_base_str;
    use stratomicon_ruleset::{compile, RulesetInput, RulesetOrigin};

    use super::*;

    const ACME_LINK_RULESET: &str = r"NOM 1.0.0

ruleset 9aCmErS001 2026-12-06T00:00:00Z {
    ruleset_spec 0.5.0
    version 0.1.0
    namespace acme

    entity_rule ent-board 2026-12-06T00:00:00Z {
        directive acme::board
        blocks open
        field owner_ref {
            name owner_ref
            cardinality 0 1
            arg 1 {
                type entity_id
            }
        }
    }

    block_rule blk-card 2026-12-06T00:00:00Z {
        directive acme::card
        applies_to acme::board
        sub_blocks open
        field related {
            name related
            cardinality 0 4
            arg 1 {
                type node_address
            }
        }
        field note {
            name note
            cardinality 0 1
            arg 1 {
                type string
            }
        }
    }

    sub_block_rule sub-detail 2026-12-06T00:00:00Z {
        directive detail
        parent acme::card
        field target {
            name target
            cardinality 0 1
            arg 1 {
                type node_address
            }
        }
    }
}
";

    #[test]
    fn prepare_entity_rows_extracts_inline_and_ruleset_typed_field_ref_links_across_tree() {
        let ruleset_ast = parse_nom_base_str(ACME_LINK_RULESET).expect("ruleset must parse");
        let registry = compile(&[RulesetInput {
            file_node: &ruleset_ast,
            origin: RulesetOrigin::External,
            verified_namespace: "acme",
        }])
        .expect("ruleset must compile");

        let board_source = r#"NOM 1.0.0

acme::board 4bOaRd0001 2026-12-06T12:00:00Z {
    owner_ref 5cOrEdEs1g

    acme::card c1 2026-12-06T12:00:00Z {
        related 6tSkMv01aB:b2sTp1
        note "See [[4wElC0mE1a|Home]] for context."
        detail d1 {
            target 7tPlN0tE1a:tpl-body
        }
    }
}
"#;
        let board_ast = parse_nom_base_str(board_source).expect("board must parse");
        let relative_path = RelativeNomPath::parse("boards/Roadmap.nom").expect("path");
        let prepared = prepare_entity_rows(
            &relative_path,
            &board_ast,
            &registry,
            FileStatSignature::default(),
            "sha256:0000000000000000000000000000000000000000000000000000000000000000",
        );

        assert_eq!(
            prepared.links,
            vec![
                EntityLink {
                    label: None,
                    link_kind: LinkKind::FieldRef,
                    source_block_path: None,
                    source_field: "owner_ref".to_owned(),
                    target_block_path: None,
                    target_entity_id: "5cOrEdEs1g".to_owned(),
                },
                EntityLink {
                    label: None,
                    link_kind: LinkKind::FieldRef,
                    source_block_path: Some("c1".to_owned()),
                    source_field: "related".to_owned(),
                    target_block_path: Some("b2sTp1".to_owned()),
                    target_entity_id: "6tSkMv01aB".to_owned(),
                },
                EntityLink {
                    label: Some("Home".to_owned()),
                    link_kind: LinkKind::Inline,
                    source_block_path: Some("c1".to_owned()),
                    source_field: "note".to_owned(),
                    target_block_path: None,
                    target_entity_id: "4wElC0mE1a".to_owned(),
                },
                EntityLink {
                    label: None,
                    link_kind: LinkKind::FieldRef,
                    source_block_path: Some("c1:d1".to_owned()),
                    source_field: "target".to_owned(),
                    target_block_path: Some("tpl-body".to_owned()),
                    target_entity_id: "7tPlN0tE1a".to_owned(),
                },
            ]
        );
    }

    #[test]
    fn fts_body_keeps_text_past_column_cap_without_duplicating_block_fields() {
        let padding = "a".repeat(MAX_INDEXED_VALUE_BYTES + 256);
        let source = format!(
            concat!(
                "NOM 1.0.0\n\n",
                "record 4fTsLoNg01 2026-12-06T12:00:00Z {{\n",
                "    note n1 2026-12-06T12:00:00Z {{\n",
                "        body \"{padding} TailMarkerOnce\"\n",
                "    }}\n",
                "}}\n",
            ),
            padding = padding
        );
        let parsed = parse_nom_base_str(&source).expect("parse long note");
        let path = RelativeNomPath::parse("notes/Long.nom").expect("path");
        let prepared = prepare_entity_rows(
            &path,
            &parsed,
            &CompiledRegistry::empty(),
            FileStatSignature::default(),
            "sha256:0000000000000000000000000000000000000000000000000000000000000000",
        );
        assert_eq!(
            prepared.fts_body_lower.matches("tailmarkeronce").count(),
            1,
            "FTS body must contain untruncated text past 1,024 bytes exactly once without 2x duplication"
        );
        assert_eq!(
            prepared.blocks[0].plain_text.len(),
            MAX_INDEXED_VALUE_BYTES,
            "relational blocks.plain_text stays bounded at MAX_INDEXED_VALUE_BYTES"
        );
    }

    #[test]
    fn prepare_entity_rows_indexes_nested_links_inside_bold_and_italic_and_projects_external_labels(
    ) {
        let source = concat!(
            "NOM 1.0.0\n\n",
            "document 4nEsTeD001 2026-12-27T12:00:00Z {\n",
            "    text t1 2026-12-27T12:00:00Z {\n",
            "        content \"**See [[5cOrEdEs1g|Core]]** and *[[6tSkMv01aB:b1]]* plus [Guide](https://example.com) and `[[7tPlN0tE1a]]`\"\n",
            "    }\n",
            "}\n",
        );
        let parsed = parse_nom_base_str(source).expect("parse nested inline doc");
        let path = RelativeNomPath::parse("notes/Nested.nom").expect("path");
        let prepared = prepare_entity_rows(
            &path,
            &parsed,
            &CompiledRegistry::empty(),
            FileStatSignature::default(),
            "sha256:0000000000000000000000000000000000000000000000000000000000000000",
        );
        assert_eq!(
            prepared.links,
            vec![
                EntityLink {
                    label: Some("Core".to_owned()),
                    link_kind: LinkKind::Inline,
                    source_block_path: Some("t1".to_owned()),
                    source_field: "content".to_owned(),
                    target_block_path: None,
                    target_entity_id: "5cOrEdEs1g".to_owned(),
                },
                EntityLink {
                    label: None,
                    link_kind: LinkKind::Inline,
                    source_block_path: Some("t1".to_owned()),
                    source_field: "content".to_owned(),
                    target_block_path: Some("b1".to_owned()),
                    target_entity_id: "6tSkMv01aB".to_owned(),
                },
            ]
        );
        assert_eq!(
            prepared.blocks[0].plain_text,
            "See Core and 6tSkMv01aB plus Guide and [[7tPlN0tE1a]]"
        );
        assert!(prepared.fts_body_lower.contains("see core"));
        assert!(prepared.fts_body_lower.contains("guide"));
    }

    #[test]
    fn prepare_entity_rows_indexes_nested_links_and_plain_text_for_strikethrough_and_highlight() {
        let source = concat!(
            "NOM 1.0.0\n\n",
            "document 4sTrIkE001 2026-12-27T12:00:00Z {\n",
            "    text t1 2026-12-27T12:00:00Z {\n",
            "        content \"~~Drop [[5cOrEdEs1g|Old]]~~ and ==Keep [[6tSkMv01aB:b2]]== while a == 1 and b == 2\"\n",
            "    }\n",
            "}\n",
        );
        let parsed = parse_nom_base_str(source).expect("parse strikethrough highlight doc");
        let path = RelativeNomPath::parse("notes/Styled.nom").expect("path");
        let prepared = prepare_entity_rows(
            &path,
            &parsed,
            &CompiledRegistry::empty(),
            FileStatSignature::default(),
            "sha256:0000000000000000000000000000000000000000000000000000000000000000",
        );
        assert_eq!(
            prepared.links,
            vec![
                EntityLink {
                    label: Some("Old".to_owned()),
                    link_kind: LinkKind::Inline,
                    source_block_path: Some("t1".to_owned()),
                    source_field: "content".to_owned(),
                    target_block_path: None,
                    target_entity_id: "5cOrEdEs1g".to_owned(),
                },
                EntityLink {
                    label: None,
                    link_kind: LinkKind::Inline,
                    source_block_path: Some("t1".to_owned()),
                    source_field: "content".to_owned(),
                    target_block_path: Some("b2".to_owned()),
                    target_entity_id: "6tSkMv01aB".to_owned(),
                },
            ]
        );
        assert_eq!(
            prepared.blocks[0].plain_text,
            "Drop Old and Keep 6tSkMv01aB while a == 1 and b == 2"
        );
        assert!(prepared.fts_body_lower.contains("drop old"));
        assert!(prepared.fts_body_lower.contains("keep 6tskmv01ab"));
        assert!(prepared.fts_body_lower.contains("a == 1 and b == 2"));
    }

    #[test]
    fn prepare_entity_rows_extracts_field_ref_and_inline_links_inside_embedded_blocks() {
        let host_rs = parse_nom_base_str(concat!(
            "NOM 1.0.0\n",
            "ruleset 9hOsTrS001 2026-12-06T00:00:00Z {\n",
            "    ruleset_spec 0.5.0\n",
            "    version 0.1.0\n",
            "    namespace acme\n",
            "    entity_rule ent-board 2026-12-06T00:00:00Z {\n",
            "        directive acme::board\n",
            "        blocks open\n",
            "    }\n",
            "    block_rule blk-panel 2026-12-06T00:00:00Z {\n",
            "        directive acme::panel\n",
            "        applies_to acme::board\n",
            "        sub_blocks closed\n",
            "        sub_block slot 0 4\n",
            "    }\n",
            "    sub_block_rule sub-slot 2026-12-06T00:00:00Z {\n",
            "        directive slot\n",
            "        parent acme::panel\n",
            "        sub_blocks open\n",
            "        embed_blocks true\n",
            "        unknown_sub_blocks preserve\n",
            "    }\n",
            "}\n",
        ))
        .expect("host ruleset parses");
        let embed_rs = parse_nom_base_str(concat!(
            "NOM 1.0.0\n",
            "ruleset 9eMbErS001 2026-12-06T00:00:00Z {\n",
            "    ruleset_spec 0.5.0\n",
            "    version 0.1.0\n",
            "    namespace widget\n",
            "    block_rule blk-refcard 2026-12-06T00:00:00Z {\n",
            "        directive widget::refcard\n",
            "        applies_to *\n",
            "        field target_entity {\n",
            "            name target_entity\n",
            "            cardinality 1 1\n",
            "            arg 1 {\n",
            "                type entity_id\n",
            "            }\n",
            "        }\n",
            "        field caption {\n",
            "            name caption\n",
            "            cardinality 0 1\n",
            "            arg 1 {\n",
            "                type string\n",
            "            }\n",
            "        }\n",
            "    }\n",
            "}\n",
        ))
        .expect("embed ruleset parses");
        let registry = compile(&[
            RulesetInput {
                file_node: &host_rs,
                origin: RulesetOrigin::External,
                verified_namespace: "acme",
            },
            RulesetInput {
                file_node: &embed_rs,
                origin: RulesetOrigin::External,
                verified_namespace: "widget",
            },
        ])
        .expect("compile rulesets");

        let source = concat!(
            "NOM 1.0.0\n",
            "acme::board 4bOaRd0001 2026-12-06T12:00:00Z {\n",
            "    acme::panel p1 2026-12-06T12:00:00Z {\n",
            "        slot s1 {\n",
            "            widget::refcard w1 {\n",
            "                target_entity 5cOrEdEs1g\n",
            "                caption \"Linked [[6tSkMv01aB|Target]]\"\n",
            "            }\n",
            "        }\n",
            "    }\n",
            "}\n",
        );
        let parsed = parse_nom_base_str(source).expect("board parses");
        let path = RelativeNomPath::parse("boards/Embedded.nom").expect("path");
        let prepared = prepare_entity_rows(
            &path,
            &parsed,
            &registry,
            FileStatSignature::default(),
            "sha256:0000000000000000000000000000000000000000000000000000000000000000",
        );
        assert_eq!(
            prepared.links,
            vec![
                EntityLink {
                    label: None,
                    link_kind: LinkKind::FieldRef,
                    source_block_path: Some("p1:s1:w1".to_owned()),
                    source_field: "target_entity".to_owned(),
                    target_block_path: None,
                    target_entity_id: "5cOrEdEs1g".to_owned(),
                },
                EntityLink {
                    label: Some("Target".to_owned()),
                    link_kind: LinkKind::Inline,
                    source_block_path: Some("p1:s1:w1".to_owned()),
                    source_field: "caption".to_owned(),
                    target_block_path: None,
                    target_entity_id: "6tSkMv01aB".to_owned(),
                },
            ]
        );
    }

    #[test]
    fn bare_word_and_plain_quoted_fields_elide_duplicate_value_plain_allocation() {
        let source = concat!(
            "NOM 1.0.0\n\n",
            "document 4cMpCt0001 2026-12-27T12:00:00Z {\n",
            "    status open\n",
            "    summary \"Plain text\"\n",
            "    rich \"**Bold** text\"\n",
            "    text t1 2026-12-27T12:00:00Z {\n",
            "        flag true\n",
            "        body \"No markup\"\n",
            "        formatted \"*Italic*\"\n",
            "    }\n",
            "}\n",
        );
        let parsed = parse_nom_base_str(source).expect("parse compact doc");
        let path = RelativeNomPath::parse("notes/Compact.nom").expect("path");
        let prepared = prepare_entity_rows(
            &path,
            &parsed,
            &CompiledRegistry::empty(),
            FileStatSignature::default(),
            "sha256:compact",
        );
        assert_eq!(prepared.entity_fields[0].value_plain, None);
        assert_eq!(prepared.entity_fields[0].value_plain_str(), "open");
        assert_eq!(prepared.entity_fields[1].value_plain, None);
        assert_eq!(prepared.entity_fields[1].value_plain_str(), "Plain text");
        assert_eq!(
            prepared.entity_fields[2].value_plain.as_deref(),
            Some("Bold text")
        );
        assert_eq!(prepared.block_fields[0].value_plain, None);
        assert_eq!(prepared.block_fields[0].value_plain_str(), "true");
        assert_eq!(prepared.block_fields[1].value_plain, None);
        assert_eq!(prepared.block_fields[1].value_plain_str(), "No markup");
        assert_eq!(
            prepared.block_fields[2].value_plain.as_deref(),
            Some("Italic")
        );
    }

    #[test]
    fn extract_skip_counts_tracks_corrupt_and_missing_nom_files_and_logs_summary_warning() {
        use std::fs;
        use std::time::{SystemTime, UNIX_EPOCH};

        use crate::logging::LogStore;

        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_or(0, |duration| duration.as_nanos());
        let dir = std::env::temp_dir().join(format!(
            "stratomicon-extract-skip-{}-{nanos}",
            std::process::id()
        ));
        fs::create_dir_all(&dir).expect("create temp dir");

        let corrupt_path = dir.join("Corrupt.nom");
        fs::write(&corrupt_path, "NOT VALID NOM CONTENT").expect("write corrupt nom");
        let missing_path = dir.join("Missing.nom");

        let corrupt_entry = DiscoveredNomFile {
            absolute_path: corrupt_path,
            relative_path: RelativeNomPath::parse("Corrupt.nom").expect("parse corrupt path"),
            stat: FileStatSignature::default(),
        };
        let missing_entry = DiscoveredNomFile {
            absolute_path: missing_path,
            relative_path: RelativeNomPath::parse("Missing.nom").expect("parse missing path"),
            stat: FileStatSignature::default(),
        };

        let counts = ExtractSkipCounts::default();
        let registry = CompiledRegistry::empty();
        assert!(
            parse_and_prepare_nom_file_for_index(&corrupt_entry, &registry, Some(&counts))
                .is_none()
        );
        assert!(
            parse_and_prepare_nom_file_for_index(&missing_entry, &registry, Some(&counts))
                .is_none()
        );
        assert_eq!(counts.total(), 2);

        let mut log_store = LogStore::new();
        log_store.configure_from_settings(true, LogLevel::Warn, true);
        let queue = DeferredLogQueue::new(log_store.filter_gate());
        counts.log_skipped_summary(Some(&queue));
        assert!(queue.drain_into(&mut log_store));

        let snapshot = log_store.snapshot();
        let warning = snapshot
            .lines
            .iter()
            .find(|line| line.event.as_deref() == Some("index.extract.skipped_files"))
            .expect("coalesced skip summary warning must be emitted");
        assert_eq!(warning.fields.get("corrupt").map(String::as_str), Some("1"));
        assert_eq!(
            warning.fields.get("io_error").map(String::as_str),
            Some("1")
        );
        assert_eq!(
            warning.fields.get("skipped_total").map(String::as_str),
            Some("2")
        );

        let _ = fs::remove_dir_all(&dir);
    }
}
