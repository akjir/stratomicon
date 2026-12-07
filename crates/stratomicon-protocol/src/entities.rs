// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Entity-blind wire DTOs for universal `NOM Base 1.0.0` ASTs, entity summaries, details,
//! link resolution, filters, `SQLite` index statistics, and Layer 1 diagnostics.

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};
use stratomicon_core::{
    ArgumentToken, BacklinkEntry, BlockMember, BlockNode, CoreError, CreateEntityRequest,
    DeletedBlockRecord, EntityDetail, EntityFilter, EntityNode, EntitySummary, FieldNode, FileNode,
    IndexStats, NomBaseError, NomBaseErrorCode, NomDiagnostic, NomUtcTimestamp, OutgoingLinkEntry,
    RawNomSaveResult, RawNomValidation,
};

use crate::ruleset::{CompileErrorDto, ValidationReportDto};

/// Canonical default `NOM Base` header version string.
const DEFAULT_NOM_VERSION: &str = "1.0.0";

/// Maximum argument tokens accepted per field across wire boundaries (`NOM-VAL-002`).
const MAX_WIRE_ARGS_PER_FIELD: usize = 64;

/// Maximum nesting depth permitted for block nodes across wire boundaries (`NOM-VAL-002`).
const MAX_WIRE_BLOCK_DEPTH: usize = 8;

/// Maximum deleted tombstone records accepted per entity across wire boundaries (`NOM-SYNC-005`).
const MAX_WIRE_DELETED_BLOCKS: usize = 4_096;

/// Maximum direct statements accepted inside an entity or block across wire boundaries (`NOM-VAL-002`).
const MAX_WIRE_STMTS_PER_BLOCK: usize = 2_048;

/// Maximum total live blocks accepted in one wire entity payload (`NOM-VAL-002`).
const MAX_WIRE_TOTAL_BLOCKS: usize = 4_096;

/// Serializable incoming backlink DTO targeting an indexed entity.
#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BacklinkEntryDto {
    /// Optional explicit inline interlink label.
    pub label: Option<String>,
    /// Link origin classification (`"inline"` or `"field_ref"`).
    pub link_kind: &'static str,
    /// Optional colon-joined source block path (`None` for entity direct fields).
    pub source_block_path: Option<String>,
    /// Stable 10-character Base62 ID of the referencing entity.
    pub source_entity_id: String,
    /// Source `<field_name>` containing the link.
    pub source_field: String,
    /// Normalized relative `.nom` path of the referencing entity.
    pub source_relative_path: String,
    /// Display title derived from the referencing `.nom` filename stem.
    pub source_title_plain: String,
}

impl From<BacklinkEntry> for BacklinkEntryDto {
    fn from(entry: BacklinkEntry) -> Self {
        Self {
            label: entry.label,
            link_kind: entry.link_kind.as_str(),
            source_block_path: entry.source_block_path,
            source_entity_id: entry.source_entity_id,
            source_field: entry.source_field,
            source_relative_path: entry.source_relative_path,
            source_title_plain: entry.source_title_plain,
        }
    }
}

/// Request DTO accepted across IPC, HTTP, and MCP to create any Layer-1-valid `.nom` entity.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateEntityRequestDto {
    /// Optional initial Top-Level Blocks supplied by the caller or plugin.
    #[serde(default)]
    pub blocks: Vec<NomBlockDto>,
    /// Target root `<entity_directive>` name.
    pub directive: String,
    /// Optional initial direct Entity Fields supplied by the caller or plugin.
    #[serde(default)]
    pub fields: Vec<NomFieldDto>,
    /// Optional explicit relative `.nom` file path inside the vault.
    #[serde(default)]
    pub relative_path: Option<String>,
    /// Display title used to derive the `.nom` filename stem when `relative_path` is omitted.
    pub title: String,
}

impl CreateEntityRequestDto {
    /// Converts this wire request into a validated [`CreateEntityRequest`].
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when nested blocks, fields, arguments, or timestamps violate bounds.
    pub fn try_into_core(self) -> Result<CreateEntityRequest, CoreError> {
        let mut total_blocks = 0usize;
        let fields = convert_wire_fields(self.fields)?;
        let mut blocks = Vec::with_capacity(self.blocks.len().min(MAX_WIRE_TOTAL_BLOCKS));
        for block_dto in self.blocks {
            blocks.push(convert_wire_block(block_dto, 1, &mut total_blocks)?);
        }
        Ok(CreateEntityRequest {
            blocks,
            directive: self.directive,
            fields,
            relative_path: self.relative_path,
            title: self.title,
        })
    }
}

/// Wire DTO describing one `deleted` tombstone entry inside a `.nom` file (`NOM Sync 1.0.0`).
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DeletedBlockRecordDto {
    /// Stable deleted Top-Level Block identifier.
    pub block_id: String,
    /// UTC timestamp when the Top-Level Block was deleted (`YYYY-MM-DDTHH:MM:SSZ`).
    pub deleted_at: String,
}

impl From<DeletedBlockRecord> for DeletedBlockRecordDto {
    fn from(record: DeletedBlockRecord) -> Self {
        Self {
            block_id: record.block_id,
            deleted_at: record.deleted_at.to_string(),
        }
    }
}

/// Complete resolved `.nom` entity payload shared across Tauri IPC, HTTP REST, and MCP.
#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EntityDetailDto {
    /// Incoming backlinks targeting this entity from across the vault.
    pub backlinks: Vec<BacklinkEntryDto>,
    /// Complete Layer 1 `NOM Base 1.0.0` AST.
    pub file: NomFileDto,
    /// Outgoing interlinks and ruleset-typed field references emitted by this entity.
    pub outgoing_links: Vec<OutgoingLinkEntryDto>,
    /// Exact UTF-8 `.nom` source text persisted on disk.
    pub raw_nom: String,
    /// Normalized relative `.nom` file path inside the active vault.
    pub relative_path: String,
    /// Isolated `check_ruleset` authoring errors when `file.entity.directive == "ruleset"`.
    pub ruleset_errors: Vec<CompileErrorDto>,
    /// Aggregate rule-blind `SQLite` index statistics.
    pub stats: IndexStatsDto,
    /// Display title derived from the `.nom` filename stem.
    pub title: String,
    /// Read-only Layer 2 `STRAT-RULESET 0.5.0` validation report.
    pub validation: ValidationReportDto,
}

impl From<EntityDetail> for EntityDetailDto {
    fn from(detail: EntityDetail) -> Self {
        Self {
            backlinks: detail
                .backlinks
                .into_iter()
                .map(BacklinkEntryDto::from)
                .collect(),
            file: NomFileDto::from(detail.file),
            outgoing_links: detail
                .outgoing_links
                .into_iter()
                .map(OutgoingLinkEntryDto::from)
                .collect(),
            raw_nom: detail.raw_nom,
            relative_path: detail.relative_path,
            ruleset_errors: detail
                .ruleset_errors
                .into_iter()
                .map(CompileErrorDto::from)
                .collect(),
            stats: IndexStatsDto::from(detail.stats),
            title: detail.title,
            validation: ValidationReportDto::from(detail.validation),
        }
    }
}

/// Universal rule-blind filter DTO accepted by `list_entities` across IPC, HTTP, and MCP.
#[derive(Clone, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EntityFilterDto {
    /// Optional Top-Level or Nested Block directive filter.
    #[serde(default)]
    pub block_directive: Option<String>,
    /// Optional block field name filter.
    #[serde(default)]
    pub block_field_name: Option<String>,
    /// Optional block field plain-text value filter paired with `block_field_name`.
    #[serde(default)]
    pub block_field_value: Option<String>,
    /// Optional exact root `<entity_directive>` filter.
    #[serde(default)]
    pub directive: Option<String>,
    /// Optional direct Entity field name filter.
    #[serde(default)]
    pub entity_field_name: Option<String>,
    /// Optional direct Entity field plain-text value filter paired with `entity_field_name`.
    #[serde(default)]
    pub entity_field_value: Option<String>,
    /// Optional maximum number of entities to return.
    #[serde(default)]
    pub limit: Option<usize>,
    /// Optional case-insensitive substring query across titles, paths, fields, and block text.
    #[serde(default)]
    pub search_query: Option<String>,
}

impl From<EntityFilterDto> for EntityFilter {
    fn from(dto: EntityFilterDto) -> Self {
        Self {
            block_directive: dto.block_directive,
            block_field_name: dto.block_field_name,
            block_field_value: dto.block_field_value,
            directive: dto.directive,
            entity_field_name: dto.entity_field_name,
            entity_field_value: dto.entity_field_value,
            limit: dto.limit,
            search_query: dto.search_query,
        }
    }
}

/// Indexed entity metadata summary DTO exposed in vault listings and search results.
#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EntitySummaryDto {
    /// Number of Top-Level Blocks inside the entity.
    pub block_count: usize,
    /// Root `<entity_directive>` name.
    pub directive: String,
    /// Direct Entity Fields stored on the root Entity node in declaration order.
    pub fields: Vec<NomFieldDto>,
    /// Immutable 10-character Base62 `<entity_id>`.
    pub id: String,
    /// Entity UTC revision timestamp (`YYYY-MM-DDTHH:MM:SSZ`).
    pub modified: String,
    /// Normalized relative `.nom` file path inside the active vault.
    pub relative_path: String,
    /// Display title derived from the `.nom` filename stem.
    pub title_plain: String,
}

impl From<EntitySummary> for EntitySummaryDto {
    fn from(summary: EntitySummary) -> Self {
        Self {
            block_count: summary.block_count,
            directive: summary.directive,
            fields: summary.fields.into_iter().map(NomFieldDto::from).collect(),
            id: summary.id,
            modified: summary.modified.to_string(),
            relative_path: summary.relative_path,
            title_plain: summary.title_plain,
        }
    }
}

/// Aggregate rule-blind `SQLite` index statistics DTO.
#[derive(Clone, Debug, Default, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct IndexStatsDto {
    /// Total indexed block nodes across the vault.
    pub block_count: usize,
    /// Total indexed links whose target entity ID does not match any indexed entity.
    pub broken_link_count: usize,
    /// Total indexed Layer-1-valid `.nom` entities in the vault.
    pub entity_count: usize,
    /// Deterministic entity counts grouped by root `<entity_directive>`.
    pub entity_counts_by_directive: BTreeMap<String, usize>,
    /// Total indexed outgoing links (`inline` and `field_ref`) across the vault.
    pub link_count: usize,
}

impl From<IndexStats> for IndexStatsDto {
    fn from(stats: IndexStats) -> Self {
        Self {
            block_count: stats.block_count,
            broken_link_count: stats.broken_link_count,
            entity_count: stats.entity_count,
            entity_counts_by_directive: stats.entity_counts_by_directive,
            link_count: stats.link_count,
        }
    }
}

/// Tagged lossless Layer 1 `NOM Base 1.0.0` field argument token DTO.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case", tag = "kind", content = "value")]
pub enum NomArgTokenDto {
    /// Unquoted Layer 1 `BareWord` token.
    Bare(String),
    /// Decoded UTF-8 Layer 1 `QuotedString` token.
    Quoted(String),
}

impl From<ArgumentToken> for NomArgTokenDto {
    fn from(token: ArgumentToken) -> Self {
        match token {
            ArgumentToken::BareWord(value) => Self::Bare(value),
            ArgumentToken::QuotedString(value) => Self::Quoted(value),
        }
    }
}

impl From<NomArgTokenDto> for ArgumentToken {
    fn from(dto: NomArgTokenDto) -> Self {
        match dto {
            NomArgTokenDto::Bare(value) => Self::BareWord(value),
            NomArgTokenDto::Quoted(value) => Self::QuotedString(value),
        }
    }
}

/// Recursive Layer 1 `NOM Base 1.0.0` block DTO representing Top-Level Blocks and Nested Sub-Blocks.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NomBlockDto {
    /// Ordered interleaved child fields and nested sub-blocks.
    #[serde(default)]
    pub children: Vec<NomBlockMemberDto>,
    /// Block `<directive_name>`.
    pub directive: String,
    /// Stable block identifier (`<block_id>`).
    pub id: String,
    /// UTC revision timestamp for Top-Level Blocks (`None` on Nested Sub-Blocks).
    #[serde(default)]
    pub modified: Option<String>,
}

impl From<BlockNode> for NomBlockDto {
    fn from(block: BlockNode) -> Self {
        Self {
            children: block
                .children
                .into_iter()
                .map(NomBlockMemberDto::from)
                .collect(),
            directive: block.directive,
            id: block.id,
            modified: block.modified.map(|timestamp| timestamp.to_string()),
        }
    }
}

/// Ordered member inside a [`NomBlockDto`]: either a direct field or a nested sub-block.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case", tag = "kind")]
pub enum NomBlockMemberDto {
    /// Direct field statement inside the enclosing block.
    Field(NomFieldDto),
    /// Nested child sub-block statement inside the enclosing block.
    SubBlock(NomBlockDto),
}

impl From<BlockMember> for NomBlockMemberDto {
    fn from(member: BlockMember) -> Self {
        match member {
            BlockMember::Field(field) => Self::Field(NomFieldDto::from(field)),
            BlockMember::SubBlock(sub_block) => Self::SubBlock(NomBlockDto::from(sub_block)),
        }
    }
}

/// Structured Layer 1 `.nom` syntax or duplicate-ID diagnostic with UTF-16 editor coordinates.
#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NomDiagnosticDto {
    /// Stable machine-readable error code matching `CoreError::code`.
    pub code: String,
    /// One-based exclusive end column in UTF-16 code units.
    pub end_column: usize,
    /// One-based end line number.
    pub end_line: usize,
    /// Exclusive end offset in UTF-16 code units.
    pub end_offset: usize,
    /// Sanitized Sentence-case human-readable diagnostic message.
    pub message: String,
    /// One-based inclusive start column in UTF-16 code units.
    pub start_column: usize,
    /// One-based start line number.
    pub start_line: usize,
    /// Inclusive start offset in UTF-16 code units.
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

/// Layer 1 `NOM Base 1.0.0` root Entity node DTO.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NomEntityDto {
    /// Ordered Top-Level Blocks owned by this entity.
    #[serde(default)]
    pub blocks: Vec<NomBlockDto>,
    /// Root `<entity_directive>` name.
    pub directive: String,
    /// Direct Entity Fields in declaration order.
    #[serde(default)]
    pub fields: Vec<NomFieldDto>,
    /// Immutable 10-character Base62 `<entity_id>`.
    pub id: String,
    /// Entity UTC revision timestamp (`YYYY-MM-DDTHH:MM:SSZ`), optional on save input.
    #[serde(default)]
    pub modified: Option<String>,
}

impl From<EntityNode> for NomEntityDto {
    fn from(entity: EntityNode) -> Self {
        Self {
            blocks: entity.blocks.into_iter().map(NomBlockDto::from).collect(),
            directive: entity.directive,
            fields: entity.fields.into_iter().map(NomFieldDto::from).collect(),
            id: entity.id,
            modified: Some(entity.modified.to_string()),
        }
    }
}

/// Layer 1 `NOM Base 1.0.0` field statement DTO preserving exact argument token forms.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NomFieldDto {
    /// Ordered argument tokens (`bare` or `quoted`).
    pub arguments: Vec<NomArgTokenDto>,
    /// Field `<field_name>` directive.
    pub name: String,
}

impl From<FieldNode> for NomFieldDto {
    fn from(field: FieldNode) -> Self {
        Self {
            arguments: field
                .arguments
                .into_iter()
                .map(NomArgTokenDto::from)
                .collect(),
            name: field.name,
        }
    }
}

/// Complete Layer 1 `NOM Base 1.0.0` file AST DTO shared across IPC, HTTP, and MCP.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NomFileDto {
    /// Retained trailing `deleted` block tombstones (`NOM Sync 1.0.0`).
    #[serde(default)]
    pub deleted: Vec<DeletedBlockRecordDto>,
    /// Root entity declaration and body.
    pub entity: NomEntityDto,
    /// Exact `NOM Base` header version string (defaults to `"1.0.0"`).
    #[serde(default = "default_nom_version")]
    pub nom_version: String,
}

impl NomFileDto {
    /// Converts this wire AST DTO into a validated Layer 1 [`FileNode`].
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::NomBase`] when bounds, nesting depth, or timestamps are invalid.
    pub fn try_into_core(self) -> Result<FileNode, CoreError> {
        if self.deleted.len() > MAX_WIRE_DELETED_BLOCKS {
            return Err(CoreError::NomBase(NomBaseError::new(
                NomBaseErrorCode::LimitExceeded,
                1,
                1,
            )));
        }
        let modified = match self.entity.modified {
            Some(ref raw) => parse_wire_timestamp(raw)?,
            None => NomUtcTimestamp::now(),
        };
        let fields = convert_wire_fields(self.entity.fields)?;
        let mut total_blocks = 0usize;
        let mut blocks = Vec::with_capacity(self.entity.blocks.len().min(MAX_WIRE_TOTAL_BLOCKS));
        for block_dto in self.entity.blocks {
            blocks.push(convert_wire_block(block_dto, 1, &mut total_blocks)?);
        }
        let mut deleted = Vec::with_capacity(self.deleted.len());
        for record in self.deleted {
            deleted.push(DeletedBlockRecord {
                block_id: record.block_id,
                deleted_at: parse_wire_timestamp(&record.deleted_at)?,
            });
        }
        Ok(FileNode {
            deleted,
            entity: EntityNode {
                blocks,
                directive: self.entity.directive,
                fields,
                id: self.entity.id,
                modified,
                span: None,
            },
            nom_version: self.nom_version,
        })
    }
}

impl From<FileNode> for NomFileDto {
    fn from(file: FileNode) -> Self {
        Self {
            deleted: file
                .deleted
                .into_iter()
                .map(DeletedBlockRecordDto::from)
                .collect(),
            entity: NomEntityDto::from(file.entity),
            nom_version: file.nom_version,
        }
    }
}

/// Serializable outgoing link DTO emitted by an entity with live target resolution.
#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OutgoingLinkEntryDto {
    /// Optional explicit inline interlink label.
    pub label: Option<String>,
    /// Link origin classification (`"inline"` or `"field_ref"`).
    pub link_kind: &'static str,
    /// Optional colon-joined source block path (`None` for entity direct fields).
    pub source_block_path: Option<String>,
    /// Source `<field_name>` containing the link.
    pub source_field: String,
    /// Optional colon-joined target block path inside `target_entity_id`.
    pub target_block_path: Option<String>,
    /// Target 10-character Base62 `<entity_id>`.
    pub target_entity_id: String,
    /// Resolved relative `.nom` path of the target entity when indexed.
    pub target_relative_path: Option<String>,
    /// Resolved filename-stem display title of the target entity when indexed.
    pub target_title_plain: Option<String>,
}

impl From<OutgoingLinkEntry> for OutgoingLinkEntryDto {
    fn from(entry: OutgoingLinkEntry) -> Self {
        Self {
            label: entry.label,
            link_kind: entry.link_kind.as_str(),
            source_block_path: entry.source_block_path,
            source_field: entry.source_field,
            target_block_path: entry.target_block_path,
            target_entity_id: entry.target_entity_id,
            target_relative_path: entry.target_relative_path,
            target_title_plain: entry.target_title_plain,
        }
    }
}

/// Serializable outcome DTO returned after saving raw `.nom` text directly to a vault file.
#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case", tag = "status")]
pub enum RawNomSaveResultDto {
    /// File was saved with Layer 1 syntax or duplicate-ID errors and removed from `SQLite`.
    #[serde(rename_all = "camelCase")]
    Invalid {
        /// Structured Layer 1 diagnostic with UTF-16 highlight coordinates.
        diagnostic: NomDiagnosticDto,
        /// Exact raw `.nom` text persisted on disk.
        raw_nom: String,
        /// Normalized relative `.nom` path inside the vault.
        relative_path: String,
        /// Aggregate `SQLite` index statistics.
        stats: Box<IndexStatsDto>,
        /// Display title derived from the `.nom` filename stem.
        title: String,
    },
    /// File passed Layer 1 decoding and ID uniqueness, saved, and updated `SQLite`.
    #[serde(rename_all = "camelCase")]
    Valid {
        /// Complete resolved `.nom` entity detail (including non-blocking Layer 2 diagnostics).
        detail: Box<EntityDetailDto>,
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
                diagnostic: NomDiagnosticDto::from(*diagnostic),
                raw_nom,
                relative_path,
                stats: Box::new(IndexStatsDto::from(*stats)),
                title,
            },
            RawNomSaveResult::Valid { detail } => Self::Valid {
                detail: Box::new(EntityDetailDto::from(*detail)),
            },
        }
    }
}

/// Non-mutating validation snapshot DTO returned by `validate_raw_nom`.
#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RawNomValidationDto {
    /// Layer 1 syntax or duplicate-ID diagnostic when `valid == false`.
    pub diagnostic: Option<NomDiagnosticDto>,
    /// Isolated `check_ruleset` authoring errors when `entity.directive == "ruleset"`.
    pub ruleset_errors: Vec<CompileErrorDto>,
    /// True when Layer 1 decoding and vault entity-ID uniqueness succeeded.
    pub valid: bool,
    /// Read-only Layer 2 `STRAT-RULESET 0.5.0` validation report when Layer 1 succeeded.
    pub validation: Option<ValidationReportDto>,
}

impl From<RawNomValidation> for RawNomValidationDto {
    fn from(validation: RawNomValidation) -> Self {
        Self {
            diagnostic: validation.diagnostic.map(NomDiagnosticDto::from),
            ruleset_errors: validation
                .ruleset_errors
                .into_iter()
                .map(CompileErrorDto::from)
                .collect(),
            valid: validation.valid,
            validation: validation.validation.map(ValidationReportDto::from),
        }
    }
}

/// Converts a bounded [`NomBlockDto`] tree into a Layer 1 [`BlockNode`].
fn convert_wire_block(
    dto: NomBlockDto,
    depth: usize,
    total_blocks: &mut usize,
) -> Result<BlockNode, CoreError> {
    if depth > MAX_WIRE_BLOCK_DEPTH || *total_blocks >= MAX_WIRE_TOTAL_BLOCKS {
        return Err(CoreError::NomBase(NomBaseError::new(
            NomBaseErrorCode::LimitExceeded,
            1,
            1,
        )));
    }
    *total_blocks += 1;

    let modified = match dto.modified {
        Some(ref raw) => Some(parse_wire_timestamp(raw)?),
        None => None,
    };

    if dto.children.len() > MAX_WIRE_STMTS_PER_BLOCK {
        return Err(CoreError::NomBase(NomBaseError::new(
            NomBaseErrorCode::LimitExceeded,
            1,
            1,
        )));
    }

    let mut children = Vec::with_capacity(dto.children.len());
    for member in dto.children {
        match member {
            NomBlockMemberDto::Field(field_dto) => {
                children.push(BlockMember::Field(convert_wire_field(field_dto)?));
            }
            NomBlockMemberDto::SubBlock(sub_block_dto) => {
                children.push(BlockMember::SubBlock(convert_wire_block(
                    sub_block_dto,
                    depth + 1,
                    total_blocks,
                )?));
            }
        }
    }

    Ok(BlockNode {
        children,
        directive: dto.directive,
        id: dto.id,
        modified,
        span: None,
    })
}

/// Converts one [`NomFieldDto`] into a Layer 1 [`FieldNode`] while enforcing argument bounds.
fn convert_wire_field(dto: NomFieldDto) -> Result<FieldNode, CoreError> {
    if dto.arguments.is_empty() || dto.arguments.len() > MAX_WIRE_ARGS_PER_FIELD {
        return Err(CoreError::NomBase(NomBaseError::new(
            NomBaseErrorCode::LimitExceeded,
            1,
            1,
        )));
    }
    let arguments = dto.arguments.into_iter().map(ArgumentToken::from).collect();
    Ok(FieldNode {
        argument_spans: Vec::new(),
        arguments,
        name: dto.name,
        span: None,
    })
}

/// Converts a bounded list of direct [`NomFieldDto`]s into Layer 1 [`FieldNode`]s.
fn convert_wire_fields(dtos: Vec<NomFieldDto>) -> Result<Vec<FieldNode>, CoreError> {
    if dtos.len() > MAX_WIRE_STMTS_PER_BLOCK {
        return Err(CoreError::NomBase(NomBaseError::new(
            NomBaseErrorCode::LimitExceeded,
            1,
            1,
        )));
    }
    let mut fields = Vec::with_capacity(dtos.len());
    for dto in dtos {
        fields.push(convert_wire_field(dto)?);
    }
    Ok(fields)
}

/// Default `NOM Base` version used by serde when omitted on input.
fn default_nom_version() -> String {
    DEFAULT_NOM_VERSION.to_owned()
}

/// Parses a strict `NOM-TYPE-001` timestamp string or returns a typed `NomBase` error.
fn parse_wire_timestamp(raw: &str) -> Result<NomUtcTimestamp, CoreError> {
    NomUtcTimestamp::parse_strict(raw).ok_or_else(|| {
        CoreError::NomBase(NomBaseError::new(NomBaseErrorCode::InvalidTimestamp, 1, 1))
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn nom_file_dto_round_trips_nested_blocks_and_token_forms_losslessly() {
        let dto = NomFileDto {
            deleted: vec![DeletedBlockRecordDto {
                block_id: "old1".to_owned(),
                deleted_at: "2026-12-06T11:00:00Z".to_owned(),
            }],
            entity: NomEntityDto {
                blocks: vec![NomBlockDto {
                    children: vec![
                        NomBlockMemberDto::Field(NomFieldDto {
                            arguments: vec![
                                NomArgTokenDto::Bare("open".to_owned()),
                                NomArgTokenDto::Quoted("Hello world".to_owned()),
                            ],
                            name: "status".to_owned(),
                        }),
                        NomBlockMemberDto::SubBlock(NomBlockDto {
                            children: vec![NomBlockMemberDto::Field(NomFieldDto {
                                arguments: vec![NomArgTokenDto::Quoted("Sub note".to_owned())],
                                name: "note".to_owned(),
                            })],
                            directive: "detail".to_owned(),
                            id: "d1".to_owned(),
                            modified: None,
                        }),
                    ],
                    directive: "acme_card".to_owned(),
                    id: "c1".to_owned(),
                    modified: Some("2026-12-06T12:00:00Z".to_owned()),
                }],
                directive: "acme_board".to_owned(),
                fields: vec![NomFieldDto {
                    arguments: vec![NomArgTokenDto::Bare("1.0.0".to_owned())],
                    name: "board_spec".to_owned(),
                }],
                id: "4bOaRd0001".to_owned(),
                modified: Some("2026-12-06T12:00:00Z".to_owned()),
            },
            nom_version: "1.0.0".to_owned(),
        };

        let json = serde_json::to_string(&dto).expect("serialize wire AST");
        let parsed: NomFileDto = serde_json::from_str(&json).expect("deserialize wire AST");
        let core_file = parsed.try_into_core().expect("convert to FileNode");
        let round_tripped = NomFileDto::from(core_file);
        assert_eq!(round_tripped, dto);
    }

    #[test]
    fn nom_file_dto_rejects_invalid_timestamp_and_excessive_nesting_depth() {
        let mut deep = NomBlockDto {
            children: Vec::new(),
            directive: "leaf".to_owned(),
            id: "b9".to_owned(),
            modified: None,
        };
        for depth in (1..=MAX_WIRE_BLOCK_DEPTH).rev() {
            deep = NomBlockDto {
                children: vec![NomBlockMemberDto::SubBlock(deep)],
                directive: "node".to_owned(),
                id: format!("b{depth}"),
                modified: None,
            };
        }
        let too_deep = NomFileDto {
            deleted: Vec::new(),
            entity: NomEntityDto {
                blocks: vec![deep],
                directive: "acme_board".to_owned(),
                fields: Vec::new(),
                id: "4bOaRd0001".to_owned(),
                modified: Some("2026-12-06T12:00:00Z".to_owned()),
            },
            nom_version: "1.0.0".to_owned(),
        };
        assert!(too_deep.try_into_core().is_err());

        let bad_timestamp = NomFileDto {
            deleted: Vec::new(),
            entity: NomEntityDto {
                blocks: Vec::new(),
                directive: "acme_board".to_owned(),
                fields: Vec::new(),
                id: "4bOaRd0001".to_owned(),
                modified: Some("not-a-timestamp".to_owned()),
            },
            nom_version: "1.0.0".to_owned(),
        };
        assert!(bad_timestamp.try_into_core().is_err());
    }
}
