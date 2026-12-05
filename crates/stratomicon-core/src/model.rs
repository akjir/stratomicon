// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Pure domain models for `.nom` documents, building blocks, templates, and query results.

use std::collections::HashSet;

use crate::error::CoreError;
use crate::inline::{extract_links, is_valid_identifier, to_plain_text, MAX_IDENTIFIER_BYTES};

/// Default query limit when a `query` block omits an explicit `limit` directive.
pub const DEFAULT_QUERY_LIMIT: u32 = 50;

/// Maximum permitted blocks inside a single `.nom` document.
pub const MAX_BLOCKS_PER_DOCUMENT: usize = 512;

/// Maximum supported heading level (`H6`).
pub const MAX_HEADING_LEVEL: u8 = 6;

/// Maximum permitted query block result limit.
pub const MAX_QUERY_LIMIT: u32 = 200;

/// Maximum permitted statements or items inside a single block.
pub const MAX_STATEMENTS_PER_BLOCK: usize = 256;

/// Minimum supported heading level (`H1`).
pub const MIN_HEADING_LEVEL: u8 = 1;

/// Incoming backlink pointing to a target document from another document field.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct BacklinkEntry {
    /// Optional explicit label written in the source interlink.
    pub label: Option<String>,
    /// Optional source block ID where the interlink appeared.
    pub source_block_id: Option<String>,
    /// Stable ID of the referencing document.
    pub source_document_id: String,
    /// Field name within the source document or block.
    pub source_field: String,
    /// Relative `.nom` path of the referencing document.
    pub source_relative_path: String,
    /// Document title derived from the referencing `.nom` filename stem.
    pub source_title_plain: String,
}

/// Typed content payload for a building block inside a `.nom` document.
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum BlockPayload {
    /// Highlighted callout block with tone, heading, and body text.
    Callout {
        /// Body text supporting inline formatting and interlinks.
        body: String,
        /// Heading text supporting inline formatting and interlinks.
        heading: String,
        /// Semantic callout tone.
        tone: CalloutTone,
    },
    /// Ordered checklist block whose items support inline formatting and interlinks.
    Checklist {
        /// Checklist items in display order.
        items: Vec<ChecklistItem>,
    },
    /// Unknown or future declarative block preserved losslessly across parse and serialize.
    Custom {
        /// Unrecognized block type identifier.
        block_type: String,
        /// Ordered key-argument directives contained in the block.
        entries: Vec<CustomBlockEntry>,
    },
    /// Structural section heading block (`H1` to `H6`) with optional hierarchical numbering.
    Heading {
        /// Whether numbering continues from preceding headings (`true`) or resets to `1` (`false`).
        continuous: bool,
        /// Heading level from `1` (`H1`) through `6` (`H6`).
        level: u8,
        /// Whether this heading displays a hierarchical decimal number (`H1` to `H3` only).
        numbered: bool,
        /// Heading text supporting inline formatting and interlinks.
        text: String,
    },
    /// Structured key-value properties block whose values support inline formatting and interlinks.
    Properties {
        /// Ordered key-value property entries.
        entries: Vec<PropertyEntry>,
    },
    /// Live declarative `SQLite` query block.
    Query(QueryBlock),
    /// Standard rich-text paragraph block.
    Text {
        /// Paragraph text supporting inline formatting and interlinks.
        body: String,
    },
}

impl BlockPayload {
    /// Projects the block's human-readable text content to plain text for `SQLite` search indexing.
    #[must_use]
    pub(crate) fn to_plain_text(&self) -> String {
        match self {
            Self::Callout { body, heading, .. } => {
                join_non_empty(&[to_plain_text(heading), to_plain_text(body)])
            }
            Self::Checklist { items } => collect_checklist_plain_text(items),
            Self::Custom { entries, .. } => collect_custom_plain_text(entries),
            Self::Heading { text, .. } => to_plain_text(text),
            Self::Properties { entries } => collect_properties_plain_text(entries),
            Self::Query(query) => to_plain_text(&query.heading),
            Self::Text { body } => to_plain_text(body),
        }
    }

    /// Returns the canonical `.nom` block type identifier.
    #[must_use]
    pub(crate) fn type_name(&self) -> &str {
        match self {
            Self::Callout { .. } => "callout",
            Self::Checklist { .. } => "checklist",
            Self::Custom { block_type, .. } => block_type.as_str(),
            Self::Heading { .. } => "heading",
            Self::Properties { .. } => "properties",
            Self::Query(_) => "query",
            Self::Text { .. } => "text",
        }
    }
}

/// Semantic visual tone for a `callout` building block.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum CalloutTone {
    /// Informational highlight.
    Info,
    /// Neutral note highlight.
    Note,
    /// Warning highlight.
    Warn,
}

impl CalloutTone {
    /// Returns the canonical lowercase `.nom` string for this tone.
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Info => "info",
            Self::Note => "note",
            Self::Warn => "warn",
        }
    }

    /// Parses a canonical callout tone string.
    #[must_use]
    pub fn from_str_name(value: &str) -> Option<Self> {
        match value {
            "info" => Some(Self::Info),
            "note" => Some(Self::Note),
            "warn" => Some(Self::Warn),
            _ => None,
        }
    }
}

/// Single checkable item inside a `checklist` building block.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ChecklistItem {
    /// Completion state of the item.
    pub done: bool,
    /// Item text supporting inline formatting and interlinks.
    pub text: String,
}

/// Lossless statement preserved inside an unrecognized declarative custom block.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct CustomBlockEntry {
    /// Ordered string arguments attached to the directive.
    pub arguments: Vec<String>,
    /// Directive keyword identifier.
    pub keyword: String,
}

/// High-level document classification in `.nom`.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum DocumentKind {
    /// Standard user document.
    Note,
    /// Reusable template document defining starter building blocks.
    Template,
}

impl DocumentKind {
    /// Returns the canonical lowercase `.nom` string for this kind.
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Note => "note",
            Self::Template => "template",
        }
    }

    /// Parses a canonical document kind string.
    #[must_use]
    pub fn from_str_name(value: &str) -> Option<Self> {
        match value {
            "note" => Some(Self::Note),
            "template" => Some(Self::Template),
            _ => None,
        }
    }
}

/// Extracted outgoing interlink with exact source field attribution.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct DocumentLink {
    /// Optional explicit label written inside the interlink.
    pub label: Option<String>,
    /// Optional block ID where the link appeared.
    pub source_block_id: Option<String>,
    /// Field identifier within the source document or block.
    pub source_field: String,
    /// Optional target block ID referenced after `#`.
    pub target_block_id: Option<String>,
    /// Stable target document ID.
    pub target_document_id: String,
}

/// Indexed summary row representing a document in list and search views.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct DocumentSummary {
    /// Number of building blocks contained in the document.
    pub block_count: usize,
    /// Stable path-independent document ID.
    pub id: String,
    /// Document classification (`note` or `template`).
    pub kind: DocumentKind,
    /// Normalized relative `.nom` file path within the vault.
    pub relative_path: String,
    /// Normalized document tags.
    pub tags: Vec<String>,
    /// Optional template ID that created this document.
    pub template_id: Option<String>,
    /// Document title derived from the `.nom` filename stem.
    pub title_plain: String,
}

/// Aggregate statistics describing the current `SQLite` index state.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct IndexStats {
    /// Total indexed building blocks across all documents.
    pub block_count: usize,
    /// Number of outgoing interlinks whose target document ID is currently unresolved.
    pub broken_link_count: usize,
    /// Total indexed `.nom` documents (notes plus templates).
    pub document_count: usize,
    /// Total indexed outgoing interlinks across all fields.
    pub link_count: usize,
    /// Number of indexed documents with `kind = template`.
    pub template_count: usize,
}

/// Single identified building block inside a `.nom` document.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct NomBlock {
    /// Stable block identifier unique within the parent document.
    pub id: String,
    /// Typed building block content.
    pub payload: BlockPayload,
}

/// Canonical in-memory representation of a `.nom` document.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct NomDocument {
    /// Ordered building blocks composing the document.
    pub blocks: Vec<NomBlock>,
    /// Stable path-independent document identifier.
    pub id: String,
    /// Document classification (`note` or `template`).
    pub kind: DocumentKind,
    /// Ordered document tags.
    pub tags: Vec<String>,
    /// Optional template identifier used to instantiate this document.
    pub template_id: Option<String>,
}

impl NomDocument {
    /// Extracts every interlink across all building block fields.
    #[must_use]
    pub(crate) fn extract_all_links(&self) -> Vec<DocumentLink> {
        let mut links = Vec::new();
        for block in &self.blocks {
            append_block_links(&mut links, block);
        }
        links
    }

    /// Validates identifiers, block uniqueness, and structural bounds of the document.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when any identifier, bound, or uniqueness invariant is violated.
    pub(crate) fn validate(&self) -> Result<(), CoreError> {
        if !is_valid_identifier(&self.id) {
            return Err(CoreError::InvalidIdentifier);
        }
        if let Some(template_id) = &self.template_id {
            if !is_valid_identifier(template_id) {
                return Err(CoreError::InvalidIdentifier);
            }
        }
        if self.blocks.len() > MAX_BLOCKS_PER_DOCUMENT {
            return Err(CoreError::NomMaxBlocksExceeded {
                max_blocks: MAX_BLOCKS_PER_DOCUMENT,
            });
        }

        let mut seen_block_ids = HashSet::with_capacity(self.blocks.len());
        for block in &self.blocks {
            validate_block(block, &mut seen_block_ids)?;
        }
        Ok(())
    }
}

/// Outgoing interlink resolved against the `SQLite` index.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct OutgoingLinkEntry {
    /// Optional explicit display label from the link syntax.
    pub label: Option<String>,
    /// True when the target document ID exists in the vault index.
    pub resolved: bool,
    /// Optional source block ID (`None` for title).
    pub source_block_id: Option<String>,
    /// Source field identifier.
    pub source_field: String,
    /// Optional target block ID referenced after `#`.
    pub target_block_id: Option<String>,
    /// Stable target document ID.
    pub target_document_id: String,
    /// Relative `.nom` path of the target document when resolved.
    pub target_relative_path: Option<String>,
    /// Plain-text title of the target document when resolved.
    pub target_title_plain: Option<String>,
}

/// Ordered key-value entry inside a `properties` building block.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PropertyEntry {
    /// Property key identifier.
    pub key: String,
    /// Property value in raw inline syntax (supports formatting and interlinks).
    pub value: String,
}

/// Declarative query definition stored inside a `query` building block.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct QueryBlock {
    /// Optional filter on document kind (`note` or `template`).
    pub filter_kind: Option<DocumentKind>,
    /// Optional property key filter paired with `filter_property_value`.
    pub filter_property_key: Option<String>,
    /// Optional property value filter paired with `filter_property_key`.
    pub filter_property_value: Option<String>,
    /// Optional tag filter.
    pub filter_tag: Option<String>,
    /// Optional template ID filter.
    pub filter_template: Option<String>,
    /// Display heading supporting inline formatting and interlinks.
    pub heading: String,
    /// Maximum number of matching documents returned (`1..=200`).
    pub limit: u32,
}

/// Evaluated result list for a single `query` building block in a document.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct QueryBlockResult {
    /// Block ID of the evaluated `query` block.
    pub block_id: String,
    /// Matching documents retrieved from the `SQLite` index.
    pub documents: Vec<DocumentSummary>,
}

/// Complete resolved view of one document including canonical `.nom` text, links, and query outputs.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct DocumentDetail {
    /// Incoming backlinks referencing this document from anywhere in the vault.
    pub backlinks: Vec<BacklinkEntry>,
    /// Parsed structured `.nom` document.
    pub document: NomDocument,
    /// Outgoing interlinks emitted by this document with live target resolution.
    pub outgoing_links: Vec<OutgoingLinkEntry>,
    /// Evaluated `SQLite` results for every `query` building block in this document.
    pub query_results: Vec<QueryBlockResult>,
    /// Exact canonical `.nom` plain-text representation stored on disk.
    pub raw_nom: String,
    /// Normalized relative `.nom` file path inside the vault.
    pub relative_path: String,
    /// Aggregate `SQLite` index statistics reflecting the latest vault state.
    pub stats: IndexStats,
    /// Document title derived from the `.nom` filename stem.
    pub title: String,
}

/// Derives the canonical instance block ID corresponding to a template block ID.
/// Strips a leading `tpl-` prefix when the remainder is a valid lowercase identifier.
#[must_use]
pub fn derive_instance_block_id(template_block_id: &str) -> &str {
    if let Some(stripped) = template_block_id.strip_prefix("tpl-") {
        if is_valid_identifier(stripped) {
            return stripped;
        }
    }
    template_block_id
}

/// Creates a new note document by cloning a template's building blocks with deterministic block IDs.
///
/// # Errors
///
/// Returns [`CoreError`] when the target document ID or resulting document fails validation.
pub fn instantiate_from_template(
    template: &NomDocument,
    new_document_id: &str,
) -> Result<NomDocument, CoreError> {
    if !is_valid_identifier(new_document_id) || !is_valid_identifier(&template.id) {
        return Err(CoreError::InvalidIdentifier);
    }

    let mut used_ids = HashSet::with_capacity(template.blocks.len());
    let mut cloned_blocks = Vec::with_capacity(template.blocks.len());
    for source_block in &template.blocks {
        let block_id = allocate_unique_instance_block_id(
            derive_instance_block_id(&source_block.id),
            &source_block.id,
            &mut used_ids,
        );
        cloned_blocks.push(NomBlock {
            id: block_id,
            payload: source_block.payload.clone(),
        });
    }

    let tags = template
        .tags
        .iter()
        .filter(|tag| !tag.eq_ignore_ascii_case("template"))
        .cloned()
        .collect();

    let document = NomDocument {
        blocks: cloned_blocks,
        id: new_document_id.to_owned(),
        kind: DocumentKind::Note,
        tags,
        template_id: Some(template.id.clone()),
    };
    document.validate()?;
    Ok(document)
}

/// Derives a guaranteed valid lowercase ASCII identifier (`<= 64` bytes) from a prefix, title, and discriminator.
#[must_use]
pub fn slugify_identifier(prefix: &str, raw_title: &str, discriminator: u64) -> String {
    let suffix = format!("-{discriminator}");
    let clean_prefix = sanitize_slug_fragment(prefix);
    let effective_prefix = if clean_prefix.is_empty() {
        "doc"
    } else {
        clean_prefix.as_str()
    };

    let slug_body = sanitize_slug_fragment(raw_title);
    let max_body_length = MAX_IDENTIFIER_BYTES
        .saturating_sub(effective_prefix.len())
        .saturating_sub(suffix.len())
        .saturating_sub(1);

    let mut identifier = String::with_capacity(MAX_IDENTIFIER_BYTES);
    identifier.push_str(effective_prefix);

    let trimmed_body = trim_slug_length(&slug_body, max_body_length);
    if !trimmed_body.is_empty() {
        identifier.push('-');
        identifier.push_str(trimmed_body);
    }
    identifier.push_str(&suffix);

    if identifier.len() > MAX_IDENTIFIER_BYTES {
        identifier.truncate(MAX_IDENTIFIER_BYTES);
    }
    identifier
}

/// Allocates a unique valid block identifier preferring `preferred_id`, then `fallback_id`, then `blk-<n>`.
fn allocate_unique_instance_block_id(
    preferred_id: &str,
    fallback_id: &str,
    used_ids: &mut HashSet<String>,
) -> String {
    if is_valid_identifier(preferred_id) && used_ids.insert(preferred_id.to_owned()) {
        return preferred_id.to_owned();
    }
    if is_valid_identifier(fallback_id) && used_ids.insert(fallback_id.to_owned()) {
        return fallback_id.to_owned();
    }

    let mut counter = used_ids.len() + 1;
    loop {
        let candidate = format!("blk-{counter}");
        if used_ids.insert(candidate.clone()) {
            return candidate;
        }
        counter += 1;
    }
}

/// Extracts interlinks from a single building block into `output`.
fn append_block_links(output: &mut Vec<DocumentLink>, block: &NomBlock) {
    let block_id = Some(block.id.as_str());
    match &block.payload {
        BlockPayload::Callout { body, heading, .. } => {
            append_field_links(output, block_id, "heading", heading);
            append_field_links(output, block_id, "body", body);
        }
        BlockPayload::Checklist { items } => {
            append_checklist_links(output, block_id, items);
        }
        BlockPayload::Custom { entries, .. } => {
            append_custom_links(output, block_id, entries);
        }
        BlockPayload::Heading { text, .. } => {
            append_field_links(output, block_id, "text", text);
        }
        BlockPayload::Properties { entries } => {
            append_property_links(output, block_id, entries);
        }
        BlockPayload::Query(query) => {
            append_field_links(output, block_id, "heading", &query.heading);
        }
        BlockPayload::Text { body } => {
            append_field_links(output, block_id, "body", body);
        }
    }
}

/// Extracts interlinks from every item of a checklist block.
fn append_checklist_links(
    output: &mut Vec<DocumentLink>,
    block_id: Option<&str>,
    items: &[ChecklistItem],
) {
    for (position, item) in items.iter().enumerate() {
        let field_name = format!("item:{position}");
        append_field_links(output, block_id, &field_name, &item.text);
    }
}

/// Extracts interlinks from every string argument of a custom block.
fn append_custom_links(
    output: &mut Vec<DocumentLink>,
    block_id: Option<&str>,
    entries: &[CustomBlockEntry],
) {
    for (entry_index, entry) in entries.iter().enumerate() {
        append_custom_entry_links(output, block_id, entry_index, entry);
    }
}

/// Extracts interlinks from one custom block directive entry.
fn append_custom_entry_links(
    output: &mut Vec<DocumentLink>,
    block_id: Option<&str>,
    entry_index: usize,
    entry: &CustomBlockEntry,
) {
    for (argument_index, argument) in entry.arguments.iter().enumerate() {
        let field_name = format!("custom:{}:{entry_index}:{argument_index}", entry.keyword);
        append_field_links(output, block_id, &field_name, argument);
    }
}

/// Extracts interlinks from one field string and appends them with source attribution.
fn append_field_links(
    output: &mut Vec<DocumentLink>,
    source_block_id: Option<&str>,
    source_field: &str,
    raw_value: &str,
) {
    for link in extract_links(raw_value) {
        output.push(DocumentLink {
            label: link.label,
            source_block_id: source_block_id.map(str::to_owned),
            source_field: source_field.to_owned(),
            target_block_id: link.block_id,
            target_document_id: link.target_id,
        });
    }
}

/// Extracts interlinks from every entry of a properties block.
fn append_property_links(
    output: &mut Vec<DocumentLink>,
    block_id: Option<&str>,
    entries: &[PropertyEntry],
) {
    for entry in entries {
        let field_name = format!("property:{}", entry.key);
        append_field_links(output, block_id, &field_name, &entry.value);
    }
}

/// Projects checklist items into a searchable plain-text summary.
fn collect_checklist_plain_text(items: &[ChecklistItem]) -> String {
    let mut parts = Vec::with_capacity(items.len());
    for item in items {
        parts.push(to_plain_text(&item.text));
    }
    join_non_empty(&parts)
}

/// Projects custom block entries into a searchable plain-text summary.
fn collect_custom_plain_text(entries: &[CustomBlockEntry]) -> String {
    let mut parts = Vec::with_capacity(entries.len());
    for entry in entries {
        parts.push(format_custom_entry_plain_text(entry));
    }
    join_non_empty(&parts)
}

/// Projects properties entries into a searchable plain-text summary.
fn collect_properties_plain_text(entries: &[PropertyEntry]) -> String {
    let mut parts = Vec::with_capacity(entries.len());
    for entry in entries {
        let plain_value = to_plain_text(&entry.value);
        parts.push(format!("{}: {plain_value}", entry.key));
    }
    join_non_empty(&parts)
}

/// Formats one custom block directive entry as plain text.
fn format_custom_entry_plain_text(entry: &CustomBlockEntry) -> String {
    let mut pieces = Vec::with_capacity(entry.arguments.len() + 1);
    pieces.push(entry.keyword.clone());
    for argument in &entry.arguments {
        pieces.push(to_plain_text(argument));
    }
    join_non_empty(&pieces)
}

/// Joins non-empty trimmed strings with a single space.
fn join_non_empty(parts: &[String]) -> String {
    let mut result = String::new();
    for part in parts {
        let trimmed = part.trim();
        if trimmed.is_empty() {
            continue;
        }
        if !result.is_empty() {
            result.push(' ');
        }
        result.push_str(trimmed);
    }
    result
}

/// Converts arbitrary text into a lowercase ASCII hyphen-delimited slug fragment.
fn sanitize_slug_fragment(raw_value: &str) -> String {
    let mut output = String::with_capacity(raw_value.len().min(MAX_IDENTIFIER_BYTES));
    let mut previous_was_hyphen = true;

    for byte in raw_value.bytes() {
        if byte.is_ascii_alphanumeric() {
            output.push(byte.to_ascii_lowercase() as char);
            previous_was_hyphen = false;
        } else if !previous_was_hyphen {
            output.push('-');
            previous_was_hyphen = true;
        }
    }

    while output.ends_with('-') {
        output.pop();
    }
    output
}

/// Truncates a slug fragment safely to `max_length` bytes without leaving a trailing hyphen.
fn trim_slug_length(slug: &str, max_length: usize) -> &str {
    let bounded = if slug.len() > max_length {
        &slug[..max_length]
    } else {
        slug
    };
    bounded.trim_end_matches('-')
}

/// Validates a single building block's ID, uniqueness, and payload invariants.
fn validate_block<'a>(
    block: &'a NomBlock,
    seen_block_ids: &mut HashSet<&'a str>,
) -> Result<(), CoreError> {
    if !is_valid_identifier(&block.id) {
        return Err(CoreError::InvalidIdentifier);
    }
    if !seen_block_ids.insert(block.id.as_str()) {
        return Err(CoreError::NomDuplicateBlockId);
    }
    validate_block_payload(&block.payload)
}

/// Validates type-specific bounds and identifiers for a block payload.
fn validate_block_payload(payload: &BlockPayload) -> Result<(), CoreError> {
    match payload {
        BlockPayload::Callout { .. } | BlockPayload::Text { .. } => Ok(()),
        BlockPayload::Checklist { items } => validate_statement_count(items.len()),
        BlockPayload::Custom {
            block_type,
            entries,
        } => validate_custom_payload(block_type, entries),
        BlockPayload::Heading { level, .. } => validate_heading_level(*level),
        BlockPayload::Properties { entries } => validate_properties_payload(entries),
        BlockPayload::Query(query) => validate_query_payload(query),
    }
}

/// Validates a custom block type name, entry count, and directive keywords.
fn validate_custom_payload(
    block_type: &str,
    entries: &[CustomBlockEntry],
) -> Result<(), CoreError> {
    if !is_valid_identifier(block_type) {
        return Err(CoreError::InvalidIdentifier);
    }
    validate_statement_count(entries.len())?;
    for entry in entries {
        if !is_valid_identifier(&entry.keyword) {
            return Err(CoreError::InvalidIdentifier);
        }
    }
    Ok(())
}

/// Validates that a heading block level lies within [`MIN_HEADING_LEVEL`]..=[`MAX_HEADING_LEVEL`].
const fn validate_heading_level(level: u8) -> Result<(), CoreError> {
    if level < MIN_HEADING_LEVEL || level > MAX_HEADING_LEVEL {
        return Err(CoreError::NomInvalidHeadingLevel { line: 1 });
    }
    Ok(())
}

/// Validates a properties block entry count and property keys.
fn validate_properties_payload(entries: &[PropertyEntry]) -> Result<(), CoreError> {
    validate_statement_count(entries.len())?;
    for entry in entries {
        if !is_valid_identifier(&entry.key) {
            return Err(CoreError::InvalidIdentifier);
        }
    }
    Ok(())
}

/// Validates a query block limit and optional identifier filters.
fn validate_query_payload(query: &QueryBlock) -> Result<(), CoreError> {
    if query.limit == 0 || query.limit > MAX_QUERY_LIMIT {
        return Err(CoreError::NomInvalidValue { line: 1 });
    }
    if let Some(template_id) = &query.filter_template {
        if !is_valid_identifier(template_id) {
            return Err(CoreError::InvalidIdentifier);
        }
    }
    if let Some(property_key) = &query.filter_property_key {
        if !is_valid_identifier(property_key) {
            return Err(CoreError::InvalidIdentifier);
        }
    }
    Ok(())
}

/// Validates that a block does not exceed [`MAX_STATEMENTS_PER_BLOCK`].
const fn validate_statement_count(count: usize) -> Result<(), CoreError> {
    if count > MAX_STATEMENTS_PER_BLOCK {
        return Err(CoreError::NomMaxStatementsExceeded {
            max_statements: MAX_STATEMENTS_PER_BLOCK,
        });
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_document() -> NomDocument {
        NomDocument {
            blocks: vec![
                NomBlock {
                    id: "blk-props".into(),
                    payload: BlockPayload::Properties {
                        entries: vec![PropertyEntry {
                            key: "owner".into(),
                            value: "[[doc-owner|Owner]]".into(),
                        }],
                    },
                },
                NomBlock {
                    id: "blk-heading".into(),
                    payload: BlockPayload::Heading {
                        continuous: true,
                        level: 1,
                        numbered: true,
                        text: "Section **One** [[doc-heading-link|Heading Ref]]".into(),
                    },
                },
                NomBlock {
                    id: "blk-body".into(),
                    payload: BlockPayload::Text {
                        body: "See [[doc-ref#blk-1]].".into(),
                    },
                },
                NomBlock {
                    id: "blk-check".into(),
                    payload: BlockPayload::Checklist {
                        items: vec![ChecklistItem {
                            done: false,
                            text: "Review [[doc-check]]".into(),
                        }],
                    },
                },
                NomBlock {
                    id: "blk-callout".into(),
                    payload: BlockPayload::Callout {
                        body: "Detail [[doc-callout-body]]".into(),
                        heading: "Head [[doc-callout-head]]".into(),
                        tone: CalloutTone::Info,
                    },
                },
                NomBlock {
                    id: "blk-query".into(),
                    payload: BlockPayload::Query(QueryBlock {
                        filter_kind: Some(DocumentKind::Note),
                        filter_property_key: Some("status".into()),
                        filter_property_value: Some("open".into()),
                        filter_tag: None,
                        filter_template: Some("tpl-task".into()),
                        heading: "Tasks for [[doc-project]]".into(),
                        limit: 25,
                    }),
                },
                NomBlock {
                    id: "blk-custom".into(),
                    payload: BlockPayload::Custom {
                        block_type: "timeline".into(),
                        entries: vec![CustomBlockEntry {
                            arguments: vec!["Milestone [[doc-milestone]]".into()],
                            keyword: "event".into(),
                        }],
                    },
                },
            ],
            id: "doc-sample".into(),
            kind: DocumentKind::Note,
            tags: vec!["core".into()],
            template_id: Some("tpl-note".into()),
        }
    }

    #[test]
    fn document_extracts_interlinks_from_every_block_field() {
        let document = sample_document();
        assert!(document.validate().is_ok());

        let links = document.extract_all_links();
        let target_ids: Vec<&str> = links
            .iter()
            .map(|entry| entry.target_document_id.as_str())
            .collect();

        assert_eq!(
            target_ids,
            vec![
                "doc-owner",
                "doc-heading-link",
                "doc-ref",
                "doc-check",
                "doc-callout-head",
                "doc-callout-body",
                "doc-project",
                "doc-milestone",
            ]
        );
        assert_eq!(links[0].source_block_id.as_deref(), Some("blk-props"));
        assert_eq!(links[0].source_field, "property:owner");
        assert_eq!(links[1].source_block_id.as_deref(), Some("blk-heading"));
        assert_eq!(links[1].source_field, "text");
    }

    #[test]
    fn heading_block_validates_level_bounds_and_projects_plain_text() {
        assert_eq!(MIN_HEADING_LEVEL, 1);
        assert_eq!(MAX_HEADING_LEVEL, 6);

        for level in MIN_HEADING_LEVEL..=MAX_HEADING_LEVEL {
            let payload = BlockPayload::Heading {
                continuous: true,
                level,
                numbered: level <= 3,
                text: "Section **Alpha** with `code` and [[doc-target|Target]]".into(),
            };
            assert_eq!(
                payload.type_name(),
                "heading",
                "type name for level {level}"
            );
            assert_eq!(
                payload.to_plain_text(),
                "Section Alpha with code and Target",
                "plain text projection for level {level}"
            );

            let document = NomDocument {
                blocks: vec![NomBlock {
                    id: format!("blk-h{level}"),
                    payload,
                }],
                id: "doc-heading-valid".into(),
                kind: DocumentKind::Note,
                tags: Vec::new(),
                template_id: None,
            };
            assert!(
                document.validate().is_ok(),
                "heading level {level} must validate"
            );
        }

        for invalid_level in [0_u8, 7, u8::MAX] {
            let invalid = NomDocument {
                blocks: vec![NomBlock {
                    id: "blk-bad-heading".into(),
                    payload: BlockPayload::Heading {
                        continuous: true,
                        level: invalid_level,
                        numbered: false,
                        text: "Out of bounds".into(),
                    },
                }],
                id: "doc-heading-invalid".into(),
                kind: DocumentKind::Note,
                tags: Vec::new(),
                template_id: None,
            };
            assert!(
                matches!(
                    invalid.validate(),
                    Err(CoreError::NomInvalidHeadingLevel { .. })
                ),
                "heading level {invalid_level} must be rejected"
            );
        }
    }

    #[test]
    fn document_validation_rejects_duplicate_blocks_invalid_ids_and_excess_limits() {
        let mut duplicate = sample_document();
        duplicate.blocks.push(NomBlock {
            id: "blk-body".into(),
            payload: BlockPayload::Text {
                body: "Duplicate".into(),
            },
        });
        assert!(matches!(
            duplicate.validate(),
            Err(CoreError::NomDuplicateBlockId)
        ));

        let mut bad_id = sample_document();
        bad_id.id = "INVALID ID".into();
        assert!(matches!(
            bad_id.validate(),
            Err(CoreError::InvalidIdentifier)
        ));

        let mut bad_query = sample_document();
        bad_query.blocks = vec![NomBlock {
            id: "blk-q".into(),
            payload: BlockPayload::Query(QueryBlock {
                filter_kind: None,
                filter_property_key: None,
                filter_property_value: None,
                filter_tag: None,
                filter_template: None,
                heading: "Too many".into(),
                limit: MAX_QUERY_LIMIT + 1,
            }),
        }];
        assert!(matches!(
            bad_query.validate(),
            Err(CoreError::NomInvalidValue { .. })
        ));
    }

    #[test]
    fn instantiate_from_template_generates_note_with_fresh_block_ids() {
        let template = NomDocument {
            blocks: vec![
                NomBlock {
                    id: "tpl-blk-props".into(),
                    payload: BlockPayload::Properties {
                        entries: vec![PropertyEntry {
                            key: "status".into(),
                            value: "open".into(),
                        }],
                    },
                },
                NomBlock {
                    id: "tpl-blk-body".into(),
                    payload: BlockPayload::Text {
                        body: "Details".into(),
                    },
                },
            ],
            id: "tpl-task".into(),
            kind: DocumentKind::Template,
            tags: vec!["task".into()],
            template_id: None,
        };

        let created = instantiate_from_template(&template, "doc-my-task")
            .expect("template instantiation must succeed");

        assert_eq!(created.id, "doc-my-task");
        assert_eq!(created.kind, DocumentKind::Note);
        assert_eq!(created.template_id.as_deref(), Some("tpl-task"));
        assert_eq!(created.blocks.len(), 2);
        assert_eq!(created.blocks[0].id, "blk-props");
        assert_eq!(created.blocks[1].id, "blk-body");
        assert_ne!(created.blocks[0].id, "tpl-blk-props");
        assert_ne!(created.blocks[0].id, created.blocks[1].id);
        assert!(created.validate().is_ok());
    }

    #[test]
    fn derive_instance_block_id_strips_tpl_prefix_when_valid() {
        assert_eq!(derive_instance_block_id("tpl-blk-props"), "blk-props");
        assert_eq!(derive_instance_block_id("blk-4"), "blk-4");
        assert_eq!(derive_instance_block_id("tpl-"), "tpl-");
        assert_eq!(derive_instance_block_id("tpl--invalid"), "tpl--invalid");
    }

    #[test]
    fn slugify_identifier_produces_valid_bounded_ids() {
        let normal = slugify_identifier("doc", "Sprint 42: Core Parser!", 7);
        assert!(is_valid_identifier(&normal));
        assert!(normal.starts_with("doc-"));

        let empty_title = slugify_identifier("doc", "!!!", 99);
        assert!(is_valid_identifier(&empty_title));

        let long_title = slugify_identifier("doc", &"LongTitle".repeat(20), 12345);
        assert!(is_valid_identifier(&long_title));
    }
}
