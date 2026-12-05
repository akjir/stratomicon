// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Shared wire DTOs for `.nom` documents, building blocks, queries, and interlink graphs.

use serde::{Deserialize, Serialize};
use stratomicon_core::{
    BacklinkEntry, BlockPayload, CalloutTone, ChecklistItem, CoreError, CreateDocumentRequest,
    CustomBlockEntry, DocumentDetail, DocumentFilter, DocumentKind, DocumentSummary, IndexStats,
    NomBlock, NomDiagnostic, NomDocument, OutgoingLinkEntry, PropertyEntry, QueryBlock,
    QueryBlockResult, RawNomSaveResult, DEFAULT_QUERY_LIMIT, MAX_HEADING_LEVEL, MIN_HEADING_LEVEL,
};

/// Aggregate `SQLite` index statistics DTO.
#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct IndexStatsDto {
    /// Total indexed building blocks.
    pub block_count: usize,
    /// Total unresolved outgoing interlinks.
    pub broken_link_count: usize,
    /// Total indexed documents.
    pub document_count: usize,
    /// Total outgoing interlinks across all fields.
    pub link_count: usize,
    /// Total indexed templates.
    pub template_count: usize,
}

impl From<IndexStats> for IndexStatsDto {
    fn from(stats: IndexStats) -> Self {
        Self {
            block_count: stats.block_count,
            broken_link_count: stats.broken_link_count,
            document_count: stats.document_count,
            link_count: stats.link_count,
            template_count: stats.template_count,
        }
    }
}

/// Serializable incoming backlink DTO.
#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BacklinkEntryDto {
    /// Optional explicit label from the source interlink.
    pub label: Option<String>,
    /// Optional source block ID.
    pub source_block_id: Option<String>,
    /// Stable ID of the referencing document.
    pub source_document_id: String,
    /// Source field identifier.
    pub source_field: String,
    /// Relative `.nom` path of the referencing document.
    pub source_relative_path: String,
    /// Plain-text title of the referencing document.
    pub source_title_plain: String,
}

impl From<BacklinkEntry> for BacklinkEntryDto {
    fn from(entry: BacklinkEntry) -> Self {
        Self {
            label: entry.label,
            source_block_id: entry.source_block_id,
            source_document_id: entry.source_document_id,
            source_field: entry.source_field,
            source_relative_path: entry.source_relative_path,
            source_title_plain: entry.source_title_plain,
        }
    }
}

/// Tagged building-block payload DTO transferred across IPC and HTTP boundaries.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase", tag = "type")]
pub enum BlockPayloadDto {
    /// Callout block with tone, heading, and body.
    #[serde(rename_all = "camelCase")]
    Callout {
        /// Body text supporting inline formatting and interlinks.
        body: String,
        /// Heading text supporting inline formatting and interlinks.
        heading: String,
        /// Semantic tone string (`info`, `note`, or `warn`).
        tone: String,
    },
    /// Checklist block with ordered checkable items.
    #[serde(rename_all = "camelCase")]
    Checklist {
        /// Checklist items in display order.
        items: Vec<ChecklistItemDto>,
    },
    /// Unrecognized declarative block preserved losslessly.
    #[serde(rename_all = "camelCase")]
    Custom {
        /// Custom `.nom` block type identifier.
        block_type: String,
        /// Ordered custom directives.
        entries: Vec<CustomBlockEntryDto>,
    },
    /// Structural section heading block (`H1` to `H6`) with optional hierarchical numbering.
    #[serde(rename_all = "camelCase")]
    Heading {
        /// Whether numbering continues from preceding headings (`true`) or resets to `1` (`false`).
        #[serde(default = "default_heading_continuous")]
        continuous: bool,
        /// Heading level (`1` through `6`).
        level: u8,
        /// Whether this heading displays a hierarchical decimal number (`H1` to `H3` only).
        #[serde(default)]
        numbered: bool,
        /// Heading text supporting inline formatting and interlinks.
        text: String,
    },
    /// Ordered key-value properties block.
    #[serde(rename_all = "camelCase")]
    Properties {
        /// Property key-value pairs.
        entries: Vec<PropertyEntryDto>,
    },
    /// Live `SQLite` query block.
    #[serde(rename_all = "camelCase")]
    Query {
        /// Optional document kind filter (`note` or `template`).
        filter_kind: Option<String>,
        /// Optional property key filter.
        filter_property_key: Option<String>,
        /// Optional property value filter.
        filter_property_value: Option<String>,
        /// Optional tag filter.
        filter_tag: Option<String>,
        /// Optional template ID filter.
        filter_template: Option<String>,
        /// Heading text supporting inline formatting and interlinks.
        heading: String,
        /// Maximum matching documents to display.
        limit: Option<u32>,
    },
    /// Plain rich-text paragraph block.
    #[serde(rename_all = "camelCase")]
    Text {
        /// Paragraph text supporting inline formatting and interlinks.
        body: String,
    },
}

impl From<BlockPayload> for BlockPayloadDto {
    fn from(payload: BlockPayload) -> Self {
        match payload {
            BlockPayload::Callout {
                body,
                heading,
                tone,
            } => Self::Callout {
                body,
                heading,
                tone: tone.as_str().to_owned(),
            },
            BlockPayload::Checklist { items } => Self::Checklist {
                items: items.into_iter().map(ChecklistItemDto::from).collect(),
            },
            BlockPayload::Custom {
                block_type,
                entries,
            } => Self::Custom {
                block_type,
                entries: entries.into_iter().map(CustomBlockEntryDto::from).collect(),
            },
            BlockPayload::Heading {
                continuous,
                level,
                numbered,
                text,
            } => Self::Heading {
                continuous,
                level,
                numbered,
                text,
            },
            BlockPayload::Properties { entries } => Self::Properties {
                entries: entries.into_iter().map(PropertyEntryDto::from).collect(),
            },
            BlockPayload::Query(query) => Self::Query {
                filter_kind: query.filter_kind.map(|kind| kind.as_str().to_owned()),
                filter_property_key: query.filter_property_key,
                filter_property_value: query.filter_property_value,
                filter_tag: query.filter_tag,
                filter_template: query.filter_template,
                heading: query.heading,
                limit: Some(query.limit),
            },
            BlockPayload::Text { body } => Self::Text { body },
        }
    }
}

impl TryFrom<BlockPayloadDto> for BlockPayload {
    type Error = CoreError;

    fn try_from(payload: BlockPayloadDto) -> Result<Self, Self::Error> {
        match payload {
            BlockPayloadDto::Callout {
                body,
                heading,
                tone,
            } => {
                let parsed_tone = CalloutTone::from_str_name(&tone)
                    .ok_or(CoreError::NomInvalidValue { line: 1 })?;
                Ok(Self::Callout {
                    body,
                    heading,
                    tone: parsed_tone,
                })
            }
            BlockPayloadDto::Checklist { items } => Ok(Self::Checklist {
                items: items.into_iter().map(ChecklistItem::from).collect(),
            }),
            BlockPayloadDto::Custom {
                block_type,
                entries,
            } => Ok(Self::Custom {
                block_type,
                entries: entries.into_iter().map(CustomBlockEntry::from).collect(),
            }),
            BlockPayloadDto::Heading {
                continuous,
                level,
                numbered,
                text,
            } => {
                if !(MIN_HEADING_LEVEL..=MAX_HEADING_LEVEL).contains(&level) {
                    return Err(CoreError::NomInvalidHeadingLevel { line: 1 });
                }
                Ok(Self::Heading {
                    continuous,
                    level,
                    numbered,
                    text,
                })
            }
            BlockPayloadDto::Properties { entries } => Ok(Self::Properties {
                entries: entries.into_iter().map(PropertyEntry::from).collect(),
            }),
            BlockPayloadDto::Query {
                filter_kind,
                filter_property_key,
                filter_property_value,
                filter_tag,
                filter_template,
                heading,
                limit,
            } => {
                let parsed_kind = parse_optional_document_kind(filter_kind.as_deref())?;
                Ok(Self::Query(QueryBlock {
                    filter_kind: parsed_kind,
                    filter_property_key: normalize_optional_text(filter_property_key),
                    filter_property_value: normalize_optional_text(filter_property_value),
                    filter_tag: normalize_optional_text(filter_tag),
                    filter_template: normalize_optional_text(filter_template),
                    heading,
                    limit: limit.unwrap_or(DEFAULT_QUERY_LIMIT),
                }))
            }
            BlockPayloadDto::Text { body } => Ok(Self::Text { body }),
        }
    }
}

/// Serializable checklist item DTO.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ChecklistItemDto {
    /// Completion state.
    pub done: bool,
    /// Item text in raw inline syntax.
    pub text: String,
}

impl From<ChecklistItem> for ChecklistItemDto {
    fn from(item: ChecklistItem) -> Self {
        Self {
            done: item.done,
            text: item.text,
        }
    }
}

impl From<ChecklistItemDto> for ChecklistItem {
    fn from(item: ChecklistItemDto) -> Self {
        Self {
            done: item.done,
            text: item.text,
        }
    }
}

/// Request DTO for creating a new `.nom` document.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateDocumentRequestDto {
    /// Document kind (`note` or `template`).
    pub kind: Option<String>,
    /// Optional explicit relative `.nom` path whose filename stem becomes the title.
    pub relative_path: Option<String>,
    /// Optional template document ID to instantiate from.
    pub template_id: Option<String>,
    /// Desired filename-stem title when `relative_path` is omitted.
    #[serde(default)]
    pub title: String,
}

impl TryFrom<CreateDocumentRequestDto> for CreateDocumentRequest {
    type Error = CoreError;

    fn try_from(request: CreateDocumentRequestDto) -> Result<Self, Self::Error> {
        let kind =
            parse_optional_document_kind(request.kind.as_deref())?.unwrap_or(DocumentKind::Note);
        Ok(Self {
            kind,
            relative_path: normalize_optional_text(request.relative_path),
            template_id: normalize_optional_text(request.template_id),
            title: request.title,
        })
    }
}

/// Serializable custom block directive DTO.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CustomBlockEntryDto {
    /// Ordered string arguments.
    pub arguments: Vec<String>,
    /// Directive keyword.
    pub keyword: String,
}

impl From<CustomBlockEntry> for CustomBlockEntryDto {
    fn from(entry: CustomBlockEntry) -> Self {
        Self {
            arguments: entry.arguments,
            keyword: entry.keyword,
        }
    }
}

impl From<CustomBlockEntryDto> for CustomBlockEntry {
    fn from(entry: CustomBlockEntryDto) -> Self {
        Self {
            arguments: entry.arguments,
            keyword: entry.keyword,
        }
    }
}

/// Complete resolved document payload transferred across IPC and HTTP boundaries.
#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DocumentDetailDto {
    /// Incoming backlinks targeting this document.
    pub backlinks: Vec<BacklinkEntryDto>,
    /// Structured document payload.
    pub document: NomDocumentDto,
    /// Outgoing interlinks with live target resolution.
    pub outgoing_links: Vec<OutgoingLinkEntryDto>,
    /// Evaluated results for every `query` block inside this document.
    pub query_results: Vec<QueryBlockResultDto>,
    /// Exact canonical `.nom` source stored on disk.
    pub raw_nom: String,
    /// Normalized relative `.nom` path inside the vault.
    pub relative_path: String,
    /// Aggregate `SQLite` index statistics reflecting the latest vault state.
    pub stats: IndexStatsDto,
    /// Document display title derived from the `.nom` filename stem.
    pub title: String,
}

impl From<DocumentDetail> for DocumentDetailDto {
    fn from(detail: DocumentDetail) -> Self {
        Self {
            backlinks: detail
                .backlinks
                .into_iter()
                .map(BacklinkEntryDto::from)
                .collect(),
            document: NomDocumentDto::from(detail.document),
            outgoing_links: detail
                .outgoing_links
                .into_iter()
                .map(OutgoingLinkEntryDto::from)
                .collect(),
            query_results: detail
                .query_results
                .into_iter()
                .map(QueryBlockResultDto::from)
                .collect(),
            raw_nom: detail.raw_nom,
            relative_path: detail.relative_path,
            stats: IndexStatsDto::from(detail.stats),
            title: detail.title,
        }
    }
}

/// Serializable filter DTO for listing and searching indexed documents.
#[derive(Clone, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DocumentFilterDto {
    /// Optional document kind (`note` or `template`).
    pub kind: Option<String>,
    /// Optional maximum result count.
    pub limit: Option<usize>,
    /// Optional property key filter.
    pub property_key: Option<String>,
    /// Optional property value filter.
    pub property_value: Option<String>,
    /// Optional case-insensitive search substring.
    pub search_query: Option<String>,
    /// Optional tag filter.
    pub tag: Option<String>,
    /// Optional template ID filter.
    pub template_id: Option<String>,
}

impl TryFrom<DocumentFilterDto> for DocumentFilter {
    type Error = CoreError;

    fn try_from(filter: DocumentFilterDto) -> Result<Self, Self::Error> {
        let kind = parse_optional_document_kind(filter.kind.as_deref())?;
        Ok(Self {
            kind,
            limit: filter.limit,
            property_key: normalize_optional_text(filter.property_key),
            property_value: normalize_optional_text(filter.property_value),
            search_query: normalize_optional_text(filter.search_query),
            tag: normalize_optional_text(filter.tag),
            template_id: normalize_optional_text(filter.template_id),
        })
    }
}

/// Serializable document summary row returned in sidebar lists and query results.
#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DocumentSummaryDto {
    /// Number of building blocks in the document.
    pub block_count: usize,
    /// Stable document ID.
    pub id: String,
    /// Document classification (`note` or `template`).
    pub kind: String,
    /// Relative `.nom` path inside the vault.
    pub relative_path: String,
    /// Document tags.
    pub tags: Vec<String>,
    /// Optional template ID used to instantiate this document.
    pub template_id: Option<String>,
    /// Display title derived from the `.nom` filename stem.
    pub title_plain: String,
}

impl From<DocumentSummary> for DocumentSummaryDto {
    fn from(summary: DocumentSummary) -> Self {
        Self {
            block_count: summary.block_count,
            id: summary.id,
            kind: summary.kind.as_str().to_owned(),
            relative_path: summary.relative_path,
            tags: summary.tags,
            template_id: summary.template_id,
            title_plain: summary.title_plain,
        }
    }
}

/// Serializable building block DTO pairing a stable ID with a tagged payload.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NomBlockDto {
    /// Stable block ID.
    pub id: String,
    /// Tagged payload fields flattened into the block object.
    #[serde(flatten)]
    pub payload: BlockPayloadDto,
}

impl From<NomBlock> for NomBlockDto {
    fn from(block: NomBlock) -> Self {
        Self {
            id: block.id,
            payload: BlockPayloadDto::from(block.payload),
        }
    }
}

impl TryFrom<NomBlockDto> for NomBlock {
    type Error = CoreError;

    fn try_from(block: NomBlockDto) -> Result<Self, Self::Error> {
        Ok(Self {
            id: block.id,
            payload: BlockPayload::try_from(block.payload)?,
        })
    }
}

/// Serializable structured `.nom` syntax or validation diagnostic with UTF-16 highlight coordinates.
#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NomDiagnosticDto {
    /// Stable machine-readable error code matching [`CoreError::code`].
    pub code: String,
    /// One-based exclusive end column in UTF-16 code units.
    pub end_column: usize,
    /// One-based end line number.
    pub end_line: usize,
    /// Exclusive end offset in UTF-16 code units within the raw `.nom` source.
    pub end_offset: usize,
    /// Sanitized Sentence-case human-readable diagnostic message.
    pub message: String,
    /// One-based inclusive start column in UTF-16 code units.
    pub start_column: usize,
    /// One-based start line number.
    pub start_line: usize,
    /// Inclusive start offset in UTF-16 code units within the raw `.nom` source.
    pub start_offset: usize,
}

impl From<NomDiagnostic> for NomDiagnosticDto {
    fn from(diagnostic: NomDiagnostic) -> Self {
        Self {
            code: diagnostic.code,
            end_column: diagnostic.end_column,
            end_line: diagnostic.end_line,
            end_offset: diagnostic.end_offset,
            message: diagnostic.message,
            start_column: diagnostic.start_column,
            start_line: diagnostic.start_line,
            start_offset: diagnostic.start_offset,
        }
    }
}

/// Serializable canonical `.nom` document DTO.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NomDocumentDto {
    /// Ordered building blocks.
    pub blocks: Vec<NomBlockDto>,
    /// Stable path-independent document ID.
    pub id: String,
    /// Document classification (`note` or `template`).
    pub kind: String,
    /// Document tags.
    #[serde(default)]
    pub tags: Vec<String>,
    /// Optional source template ID.
    pub template_id: Option<String>,
}

impl From<NomDocument> for NomDocumentDto {
    fn from(document: NomDocument) -> Self {
        Self {
            blocks: document.blocks.into_iter().map(NomBlockDto::from).collect(),
            id: document.id,
            kind: document.kind.as_str().to_owned(),
            tags: document.tags,
            template_id: document.template_id,
        }
    }
}

impl TryFrom<NomDocumentDto> for NomDocument {
    type Error = CoreError;

    fn try_from(document: NomDocumentDto) -> Result<Self, Self::Error> {
        let kind = DocumentKind::from_str_name(&document.kind)
            .ok_or(CoreError::NomInvalidValue { line: 1 })?;
        let mut blocks = Vec::with_capacity(document.blocks.len());
        for block_dto in document.blocks {
            blocks.push(NomBlock::try_from(block_dto)?);
        }
        Ok(Self {
            blocks,
            id: document.id,
            kind,
            tags: document.tags,
            template_id: normalize_optional_text(document.template_id),
        })
    }
}

/// Serializable resolved outgoing interlink DTO.
#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OutgoingLinkEntryDto {
    /// Optional explicit display label.
    pub label: Option<String>,
    /// True when the target document exists in the index.
    pub resolved: bool,
    /// Optional source block ID.
    pub source_block_id: Option<String>,
    /// Source field name.
    pub source_field: String,
    /// Optional target block ID.
    pub target_block_id: Option<String>,
    /// Stable target document ID.
    pub target_document_id: String,
    /// Resolved target relative path when present.
    pub target_relative_path: Option<String>,
    /// Resolved target plain-text title when present.
    pub target_title_plain: Option<String>,
}

impl From<OutgoingLinkEntry> for OutgoingLinkEntryDto {
    fn from(entry: OutgoingLinkEntry) -> Self {
        Self {
            label: entry.label,
            resolved: entry.resolved,
            source_block_id: entry.source_block_id,
            source_field: entry.source_field,
            target_block_id: entry.target_block_id,
            target_document_id: entry.target_document_id,
            target_relative_path: entry.target_relative_path,
            target_title_plain: entry.target_title_plain,
        }
    }
}

/// Serializable property key-value DTO.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PropertyEntryDto {
    /// Property key identifier.
    pub key: String,
    /// Property value in raw inline syntax.
    pub value: String,
}

impl From<PropertyEntry> for PropertyEntryDto {
    fn from(entry: PropertyEntry) -> Self {
        Self {
            key: entry.key,
            value: entry.value,
        }
    }
}

impl From<PropertyEntryDto> for PropertyEntry {
    fn from(entry: PropertyEntryDto) -> Self {
        Self {
            key: entry.key,
            value: entry.value,
        }
    }
}

/// Serializable live query block evaluation DTO.
#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct QueryBlockResultDto {
    /// Block ID of the evaluated query block.
    pub block_id: String,
    /// Matching documents returned by `SQLite`.
    pub documents: Vec<DocumentSummaryDto>,
}

impl From<QueryBlockResult> for QueryBlockResultDto {
    fn from(result: QueryBlockResult) -> Self {
        Self {
            block_id: result.block_id,
            documents: result
                .documents
                .into_iter()
                .map(DocumentSummaryDto::from)
                .collect(),
        }
    }
}

/// Tagged save outcome returned by `save_raw_nom_file` across IPC and HTTP boundaries.
#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case", tag = "status")]
pub enum RawNomSaveResultDto {
    /// File was saved to disk with syntax, validation, or duplicate-ID errors and excluded from `SQLite`.
    #[serde(rename_all = "camelCase")]
    Invalid {
        /// Structured syntax or validation diagnostic with highlight coordinates.
        diagnostic: NomDiagnosticDto,
        /// Exact raw `.nom` text written to disk.
        raw_nom: String,
        /// Normalized relative `.nom` path inside the vault.
        relative_path: String,
        /// Aggregate `SQLite` index statistics reflecting the updated vault state.
        stats: IndexStatsDto,
        /// Document display title derived from the `.nom` filename stem.
        title: String,
    },
    /// File parsed cleanly, serialized canonically, persisted to disk, and updated `SQLite`.
    #[serde(rename_all = "camelCase")]
    Valid {
        /// Complete resolved document detail.
        detail: Box<DocumentDetailDto>,
    },
}

impl From<RawNomSaveResult> for RawNomSaveResultDto {
    fn from(result: RawNomSaveResult) -> Self {
        match result {
            RawNomSaveResult::Invalid {
                diagnostic,
                raw_nom,
                relative_path,
                stats,
                title,
            } => Self::Invalid {
                diagnostic: NomDiagnosticDto::from(diagnostic),
                raw_nom,
                relative_path,
                stats: IndexStatsDto::from(stats),
                title,
            },
            RawNomSaveResult::Valid { detail } => Self::Valid {
                detail: Box::new(DocumentDetailDto::from(*detail)),
            },
        }
    }
}

/// Serializable live validation outcome returned by `validate_raw_nom` without touching disk.
#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RawNomValidationDto {
    /// Optional structured syntax or validation diagnostic when invalid.
    pub diagnostic: Option<NomDiagnosticDto>,
    /// True when the raw `.nom` text passed parsing, validation, and document-ID uniqueness checks.
    pub valid: bool,
}

impl From<Option<NomDiagnostic>> for RawNomValidationDto {
    fn from(diagnostic: Option<NomDiagnostic>) -> Self {
        Self {
            valid: diagnostic.is_none(),
            diagnostic: diagnostic.map(NomDiagnosticDto::from),
        }
    }
}

/// Default value for [`BlockPayloadDto::Heading::continuous`] when omitted in JSON.
const fn default_heading_continuous() -> bool {
    true
}

/// Trims an optional string and maps empty or whitespace-only values to `None`.
fn normalize_optional_text(value: Option<String>) -> Option<String> {
    value.and_then(|raw| {
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            None
        } else {
            Some(trimmed.to_owned())
        }
    })
}

/// Parses an optional document kind string into [`DocumentKind`].
fn parse_optional_document_kind(raw_kind: Option<&str>) -> Result<Option<DocumentKind>, CoreError> {
    let Some(value) = raw_kind else {
        return Ok(None);
    };
    let trimmed = value.trim();
    if trimmed.is_empty() {
        return Ok(None);
    }
    DocumentKind::from_str_name(trimmed)
        .map(Some)
        .ok_or(CoreError::NomInvalidValue { line: 1 })
}

#[cfg(test)]
mod tests {
    use serde_json::Value as JsonValue;

    use super::*;

    #[test]
    fn nom_document_dto_round_trips_all_block_variants_through_json() {
        let original = NomDocument {
            blocks: vec![
                NomBlock {
                    id: "blk-props".into(),
                    payload: BlockPayload::Properties {
                        entries: vec![PropertyEntry {
                            key: "status".into(),
                            value: "open".into(),
                        }],
                    },
                },
                NomBlock {
                    id: "blk-text".into(),
                    payload: BlockPayload::Text {
                        body: "Hello [[doc-b]]".into(),
                    },
                },
                NomBlock {
                    id: "blk-heading".into(),
                    payload: BlockPayload::Heading {
                        continuous: false,
                        level: 2,
                        numbered: true,
                        text: "Section **Two** [[doc-b]]".into(),
                    },
                },
                NomBlock {
                    id: "blk-check".into(),
                    payload: BlockPayload::Checklist {
                        items: vec![ChecklistItem {
                            done: true,
                            text: "Done".into(),
                        }],
                    },
                },
                NomBlock {
                    id: "blk-callout".into(),
                    payload: BlockPayload::Callout {
                        body: "Detail".into(),
                        heading: "Note".into(),
                        tone: CalloutTone::Warn,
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
                        heading: "Tasks".into(),
                        limit: 15,
                    }),
                },
                NomBlock {
                    id: "blk-custom".into(),
                    payload: BlockPayload::Custom {
                        block_type: "timeline".into(),
                        entries: vec![CustomBlockEntry {
                            arguments: vec!["Q4".into()],
                            keyword: "slot".into(),
                        }],
                    },
                },
            ],
            id: "doc-dto".into(),
            kind: DocumentKind::Note,
            tags: vec!["core".into()],
            template_id: Some("tpl-note".into()),
        };

        let dto = NomDocumentDto::from(original.clone());
        let encoded = serde_json::to_string(&dto).expect("DTO must serialize");
        let encoded_value: JsonValue =
            serde_json::from_str(&encoded).expect("serialized JSON must parse");
        assert!(
            encoded_value.get("title").is_none(),
            "NomDocumentDto must omit title (filename stem is the title)"
        );
        assert_eq!(encoded_value["blocks"][2]["type"], "heading");
        assert_eq!(encoded_value["blocks"][2]["id"], "blk-heading");
        assert_eq!(encoded_value["blocks"][2]["level"], 2);
        assert_eq!(
            encoded_value["blocks"][2]["text"],
            "Section **Two** [[doc-b]]"
        );
        assert_eq!(encoded_value["blocks"][2]["numbered"], true);
        assert_eq!(encoded_value["blocks"][2]["continuous"], false);
        let decoded: NomDocumentDto = serde_json::from_str(&encoded).expect("DTO must deserialize");
        let converted = NomDocument::try_from(decoded).expect("DTO must convert back");

        assert_eq!(converted, original);
    }

    #[test]
    fn nom_block_dto_rejects_out_of_range_heading_levels() {
        for invalid_level in [0_u8, 7] {
            let bad_dto = NomBlockDto {
                id: "blk-bad".into(),
                payload: BlockPayloadDto::Heading {
                    continuous: true,
                    level: invalid_level,
                    numbered: false,
                    text: "Invalid".into(),
                },
            };
            assert!(
                matches!(
                    NomBlock::try_from(bad_dto),
                    Err(CoreError::NomInvalidHeadingLevel { .. })
                ),
                "protocol DTO must reject invalid heading level {invalid_level}"
            );
        }
    }

    #[test]
    fn nom_diagnostic_and_raw_validation_dtos_serialize_expected_camel_case_fields() {
        let diagnostic = NomDiagnostic {
            code: "nom_unexpected_token".into(),
            end_column: 11,
            end_line: 3,
            end_offset: 32,
            message: "Unexpected token in .nom source (line 3)".into(),
            start_column: 5,
            start_line: 3,
            start_offset: 26,
        };
        let validation = RawNomValidationDto::from(Some(diagnostic));
        let encoded = serde_json::to_value(&validation).expect("validation DTO must serialize");
        assert_eq!(encoded["valid"], false);
        assert_eq!(encoded["diagnostic"]["code"], "nom_unexpected_token");
        assert_eq!(encoded["diagnostic"]["startLine"], 3);
        assert_eq!(encoded["diagnostic"]["startColumn"], 5);
        assert_eq!(encoded["diagnostic"]["endLine"], 3);
        assert_eq!(encoded["diagnostic"]["endColumn"], 11);
        assert_eq!(encoded["diagnostic"]["startOffset"], 26);
        assert_eq!(encoded["diagnostic"]["endOffset"], 32);

        let valid_encoded =
            serde_json::to_value(RawNomValidationDto::from(None)).expect("valid DTO serializes");
        assert_eq!(valid_encoded["valid"], true);
        assert!(valid_encoded["diagnostic"].is_null());
    }
}
