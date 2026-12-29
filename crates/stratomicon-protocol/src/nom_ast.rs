// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Entity-blind Layer 1 `NOM Base 1.0.0` AST wire DTOs and bounded wire-to-core conversions.

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};
use stratomicon_core::{
    ArgumentToken, BlockMember, BlockNode, CoreError, DeletedBlockRecord, EntityNode, FieldNode,
    FileNode, NomBaseError, NomBaseErrorCode, NomUtcTimestamp,
};

/// Canonical default `NOM Base` header version string.
const DEFAULT_NOM_VERSION: &str = "1.0.0";

/// Maximum argument tokens accepted per field across wire boundaries (`NOM-VAL-002`).
const MAX_WIRE_ARGS_PER_FIELD: usize = 64;

/// Maximum open-brace nesting depth permitted across wire boundaries (`NOM-VAL-002`).
const MAX_WIRE_BLOCK_DEPTH: usize = 8;

/// Maximum deleted tombstone records accepted per entity across wire boundaries (`NOM-SYNC-005`).
const MAX_WIRE_DELETED_BLOCKS: usize = 4_096;

/// Maximum header `key=value` attributes accepted per Entity or Top-Level Block (`NOM-VAL-002`).
const MAX_WIRE_HEADER_ATTRS: usize = 16;

/// Maximum direct statements accepted inside an entity or block across wire boundaries (`NOM-VAL-002`).
const MAX_WIRE_STMTS_PER_BLOCK: usize = 2_048;

/// Maximum total live blocks accepted in one wire entity payload (`NOM-VAL-002`).
const MAX_WIRE_TOTAL_BLOCKS: usize = 4_096;

/// Starting nesting depth of a Top-Level Block body (`NOM-MODEL-001`: entity body = 1, block = 2).
const TOP_LEVEL_BLOCK_DEPTH: usize = 2;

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
    /// Optional rule-blind `key=value` header attributes on Top-Level Blocks (empty on Nested Sub-Blocks).
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub attributes: BTreeMap<String, String>,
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
            attributes: block.attributes,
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

/// Layer 1 `NOM Base 1.0.0` root Entity node DTO.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NomEntityDto {
    /// Optional rule-blind `key=value` Entity header attributes (`0..=16`).
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub attributes: BTreeMap<String, String>,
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
            attributes: entity.attributes,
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
    /// Returns [`CoreError::NomBase`] when `nom_version` is unsupported or when bounds, nesting
    /// depth, or timestamps are invalid.
    pub fn try_into_core(self) -> Result<FileNode, CoreError> {
        if self.nom_version != DEFAULT_NOM_VERSION {
            return Err(CoreError::NomBase(NomBaseError::new(
                NomBaseErrorCode::UnsupportedVersion,
                1,
                1,
            )));
        }
        if self.deleted.len() > MAX_WIRE_DELETED_BLOCKS {
            return Err(CoreError::NomBase(NomBaseError::new(
                NomBaseErrorCode::LimitExceeded,
                1,
                1,
            )));
        }
        validate_wire_entity_statement_count(self.entity.fields.len(), self.entity.blocks.len())?;
        validate_wire_header_attributes(&self.entity.attributes, true)?;
        let modified = match self.entity.modified {
            Some(ref raw) => parse_wire_timestamp(raw)?,
            None => NomUtcTimestamp::now(),
        };
        let fields = convert_wire_fields(self.entity.fields)?;
        let blocks = convert_wire_blocks(self.entity.blocks)?;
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
                attributes: self.entity.attributes,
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

/// Converts a bounded list of field [`NomArgTokenDto`] arguments into Layer 1 [`ArgumentToken`]s.
pub(crate) fn convert_wire_arguments(
    dtos: Vec<NomArgTokenDto>,
) -> Result<Vec<ArgumentToken>, CoreError> {
    if dtos.is_empty() {
        return Err(CoreError::NomBase(NomBaseError::new(
            NomBaseErrorCode::MissingDirectiveArgument,
            1,
            1,
        )));
    }
    if dtos.len() > MAX_WIRE_ARGS_PER_FIELD {
        return Err(CoreError::NomBase(NomBaseError::new(
            NomBaseErrorCode::LimitExceeded,
            1,
            1,
        )));
    }
    Ok(dtos.into_iter().map(ArgumentToken::from).collect())
}

/// Converts a bounded list of Top-Level Block child [`NomBlockMemberDto`]s (depth 2 fields, depth 3+ sub-blocks).
pub(crate) fn convert_wire_block_children(
    dtos: Vec<NomBlockMemberDto>,
) -> Result<Vec<BlockMember>, CoreError> {
    if dtos.len() > MAX_WIRE_STMTS_PER_BLOCK {
        return Err(CoreError::NomBase(NomBaseError::new(
            NomBaseErrorCode::LimitExceeded,
            1,
            1,
        )));
    }
    let mut total_blocks = 1usize;
    let mut children = Vec::with_capacity(dtos.len());
    for member in dtos {
        match member {
            NomBlockMemberDto::Field(field_dto) => {
                children.push(BlockMember::Field(convert_wire_field(field_dto)?));
            }
            NomBlockMemberDto::SubBlock(sub_block_dto) => {
                children.push(BlockMember::SubBlock(convert_wire_block(
                    sub_block_dto,
                    TOP_LEVEL_BLOCK_DEPTH + 1,
                    &mut total_blocks,
                )?));
            }
        }
    }
    Ok(children)
}

/// Converts a bounded list of Top-Level [`NomBlockDto`]s starting at `NOM-MODEL-001` depth 2.
pub(crate) fn convert_wire_blocks(dtos: Vec<NomBlockDto>) -> Result<Vec<BlockNode>, CoreError> {
    if dtos.len() > MAX_WIRE_STMTS_PER_BLOCK {
        return Err(CoreError::NomBase(NomBaseError::new(
            NomBaseErrorCode::LimitExceeded,
            1,
            1,
        )));
    }
    let mut total_blocks = 0usize;
    let mut blocks = Vec::with_capacity(dtos.len());
    for block_dto in dtos {
        blocks.push(convert_wire_block(
            block_dto,
            TOP_LEVEL_BLOCK_DEPTH,
            &mut total_blocks,
        )?);
    }
    Ok(blocks)
}

/// Converts a bounded list of direct [`NomFieldDto`]s into Layer 1 [`FieldNode`]s.
pub(crate) fn convert_wire_fields(dtos: Vec<NomFieldDto>) -> Result<Vec<FieldNode>, CoreError> {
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

/// Enforces the `NOM-VAL-002` direct-statement cap across entity fields and Top-Level Blocks.
pub(crate) fn validate_wire_entity_statement_count(
    field_count: usize,
    block_count: usize,
) -> Result<(), CoreError> {
    if field_count.saturating_add(block_count) > MAX_WIRE_STMTS_PER_BLOCK {
        return Err(CoreError::NomBase(NomBaseError::new(
            NomBaseErrorCode::LimitExceeded,
            1,
            1,
        )));
    }
    Ok(())
}

/// Enforces `NOM-VAL-002` header-attribute cardinality and Nested Sub-Block exclusion across wire
/// boundaries.
pub(crate) fn validate_wire_header_attributes(
    attributes: &BTreeMap<String, String>,
    allowed: bool,
) -> Result<(), CoreError> {
    if !allowed && !attributes.is_empty() {
        return Err(CoreError::NomBase(NomBaseError::new(
            NomBaseErrorCode::InvalidBlockHeader,
            1,
            1,
        )));
    }
    if attributes.len() > MAX_WIRE_HEADER_ATTRS {
        return Err(CoreError::NomBase(NomBaseError::new(
            NomBaseErrorCode::LimitExceeded,
            1,
            1,
        )));
    }
    Ok(())
}

/// Enforces `NOM-VAL-002` cap on header-attribute removal lists across wire boundaries.
pub(crate) fn validate_wire_remove_attributes(keys: &[String]) -> Result<(), CoreError> {
    if keys.len() > MAX_WIRE_HEADER_ATTRS {
        return Err(CoreError::NomBase(NomBaseError::new(
            NomBaseErrorCode::LimitExceeded,
            1,
            1,
        )));
    }
    Ok(())
}

/// Enforces the `NOM-VAL-002` direct-statement cap on field-removal lists across wire boundaries.
pub(crate) fn validate_wire_remove_fields(names: &[String]) -> Result<(), CoreError> {
    if names.len() > MAX_WIRE_STMTS_PER_BLOCK {
        return Err(CoreError::NomBase(NomBaseError::new(
            NomBaseErrorCode::LimitExceeded,
            1,
            1,
        )));
    }
    Ok(())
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

    validate_wire_header_attributes(&dto.attributes, depth == TOP_LEVEL_BLOCK_DEPTH)?;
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
        attributes: dto.attributes,
        children,
        directive: dto.directive,
        id: dto.id,
        modified,
        span: None,
    })
}

/// Converts one [`NomFieldDto`] into a Layer 1 [`FieldNode`] while enforcing argument bounds.
fn convert_wire_field(dto: NomFieldDto) -> Result<FieldNode, CoreError> {
    if dto.arguments.is_empty() {
        return Err(CoreError::NomBase(NomBaseError::new(
            NomBaseErrorCode::MissingDirectiveArgument,
            1,
            1,
        )));
    }
    if dto.arguments.len() > MAX_WIRE_ARGS_PER_FIELD {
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

    fn build_nested_block_chain(block_levels: usize) -> NomBlockDto {
        let mut current = NomBlockDto {
            attributes: BTreeMap::new(),
            children: Vec::new(),
            directive: "leaf".to_owned(),
            id: format!("b{block_levels}"),
            modified: None,
        };
        for level in (1..block_levels).rev() {
            current = NomBlockDto {
                attributes: BTreeMap::new(),
                children: vec![NomBlockMemberDto::SubBlock(current)],
                directive: if level == 1 { "top" } else { "node" }.to_owned(),
                id: format!("b{level}"),
                modified: (level == 1).then(|| "2026-12-06T12:00:00Z".to_owned()),
            };
        }
        current
    }

    #[test]
    fn nom_file_dto_round_trips_nested_blocks_and_token_forms_losslessly() {
        let dto = NomFileDto {
            deleted: vec![DeletedBlockRecordDto {
                block_id: "old1".to_owned(),
                deleted_at: "2026-12-06T11:00:00Z".to_owned(),
            }],
            entity: NomEntityDto {
                attributes: BTreeMap::new(),
                blocks: vec![NomBlockDto {
                    attributes: BTreeMap::new(),
                    children: vec![
                        NomBlockMemberDto::Field(NomFieldDto {
                            arguments: vec![
                                NomArgTokenDto::Bare("open".to_owned()),
                                NomArgTokenDto::Quoted("Hello world".to_owned()),
                            ],
                            name: "status".to_owned(),
                        }),
                        NomBlockMemberDto::SubBlock(NomBlockDto {
                            attributes: BTreeMap::new(),
                            children: vec![NomBlockMemberDto::Field(NomFieldDto {
                                arguments: vec![NomArgTokenDto::Quoted("Sub note".to_owned())],
                                name: "note".to_owned(),
                            })],
                            directive: "detail".to_owned(),
                            id: "d1".to_owned(),
                            modified: None,
                        }),
                    ],
                    directive: "acme::card".to_owned(),
                    id: "c1".to_owned(),
                    modified: Some("2026-12-06T12:00:00Z".to_owned()),
                }],
                directive: "acme::board".to_owned(),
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
    fn nom_file_dto_enforces_nom_model_001_depth_8_boundary_and_field_errors() {
        // Entity (depth 1) + 7 nested block levels (depths 2..=8) matches NOM-MODEL-001 max depth 8.
        let valid_depth_8 = NomFileDto {
            deleted: Vec::new(),
            entity: NomEntityDto {
                attributes: BTreeMap::new(),
                blocks: vec![build_nested_block_chain(7)],
                directive: "acme::board".to_owned(),
                fields: Vec::new(),
                id: "4bOaRd0001".to_owned(),
                modified: Some("2026-12-06T12:00:00Z".to_owned()),
            },
            nom_version: "1.0.0".to_owned(),
        };
        assert!(
            valid_depth_8.try_into_core().is_ok(),
            "depth 8 (entity + 7 nested blocks) must succeed"
        );

        // Entity (depth 1) + 8 nested block levels (depths 2..=9) must fail with LimitExceeded.
        let too_deep = NomFileDto {
            deleted: Vec::new(),
            entity: NomEntityDto {
                attributes: BTreeMap::new(),
                blocks: vec![build_nested_block_chain(8)],
                directive: "acme::board".to_owned(),
                fields: Vec::new(),
                id: "4bOaRd0001".to_owned(),
                modified: Some("2026-12-06T12:00:00Z".to_owned()),
            },
            nom_version: "1.0.0".to_owned(),
        };
        assert!(
            matches!(
                too_deep.try_into_core(),
                Err(CoreError::NomBase(error)) if error.code == NomBaseErrorCode::LimitExceeded
            ),
            "depth 9 (entity + 8 nested blocks) must fail with LimitExceeded"
        );

        let empty_args = NomFileDto {
            deleted: Vec::new(),
            entity: NomEntityDto {
                attributes: BTreeMap::new(),
                blocks: Vec::new(),
                directive: "acme::board".to_owned(),
                fields: vec![NomFieldDto {
                    arguments: Vec::new(),
                    name: "status".to_owned(),
                }],
                id: "4bOaRd0001".to_owned(),
                modified: Some("2026-12-06T12:00:00Z".to_owned()),
            },
            nom_version: "1.0.0".to_owned(),
        };
        assert!(
            matches!(
                empty_args.try_into_core(),
                Err(CoreError::NomBase(error))
                    if error.code == NomBaseErrorCode::MissingDirectiveArgument
            ),
            "empty field arguments must fail with MissingDirectiveArgument"
        );

        let oversized_args = NomFileDto {
            deleted: Vec::new(),
            entity: NomEntityDto {
                attributes: BTreeMap::new(),
                blocks: Vec::new(),
                directive: "acme::board".to_owned(),
                fields: vec![NomFieldDto {
                    arguments: vec![
                        NomArgTokenDto::Bare("a".to_owned());
                        MAX_WIRE_ARGS_PER_FIELD + 1
                    ],
                    name: "tags".to_owned(),
                }],
                id: "4bOaRd0001".to_owned(),
                modified: Some("2026-12-06T12:00:00Z".to_owned()),
            },
            nom_version: "1.0.0".to_owned(),
        };
        assert!(
            matches!(
                oversized_args.try_into_core(),
                Err(CoreError::NomBase(error)) if error.code == NomBaseErrorCode::LimitExceeded
            ),
            "field exceeding MAX_WIRE_ARGS_PER_FIELD must fail with LimitExceeded"
        );

        let bad_timestamp = NomFileDto {
            deleted: Vec::new(),
            entity: NomEntityDto {
                attributes: BTreeMap::new(),
                blocks: Vec::new(),
                directive: "acme::board".to_owned(),
                fields: Vec::new(),
                id: "4bOaRd0001".to_owned(),
                modified: Some("not-a-timestamp".to_owned()),
            },
            nom_version: "1.0.0".to_owned(),
        };
        assert!(matches!(
            bad_timestamp.try_into_core(),
            Err(CoreError::NomBase(error)) if error.code == NomBaseErrorCode::InvalidTimestamp
        ));
    }

    #[test]
    fn nom_file_dto_rejects_unsupported_nom_versions() {
        for bad_version in ["", "0.9.0", "1.0.1", "2.0.0", " 1.0.0", "invalid"] {
            let dto = NomFileDto {
                deleted: Vec::new(),
                entity: NomEntityDto {
                    attributes: BTreeMap::new(),
                    blocks: Vec::new(),
                    directive: "document".to_owned(),
                    fields: Vec::new(),
                    id: "4bOaRd0001".to_owned(),
                    modified: Some("2026-12-06T12:00:00Z".to_owned()),
                },
                nom_version: bad_version.to_owned(),
            };
            assert!(
                matches!(
                    dto.try_into_core(),
                    Err(CoreError::NomBase(error))
                        if error.code == NomBaseErrorCode::UnsupportedVersion
                ),
                "expected UnsupportedVersion for nom_version `{bad_version}`"
            );
        }
    }

    #[test]
    fn nom_file_dto_enforces_nom_val_002_entity_direct_statement_limit() {
        let exact_blocks: Vec<NomBlockDto> = (0..MAX_WIRE_STMTS_PER_BLOCK)
            .map(|index| NomBlockDto {
                attributes: BTreeMap::new(),
                children: Vec::new(),
                directive: "text".to_owned(),
                id: format!("b{index}"),
                modified: Some("2026-12-06T12:00:00Z".to_owned()),
            })
            .collect();
        let exact_limit = NomFileDto {
            deleted: Vec::new(),
            entity: NomEntityDto {
                attributes: BTreeMap::new(),
                blocks: exact_blocks,
                directive: "document".to_owned(),
                fields: Vec::new(),
                id: "4bOaRd0001".to_owned(),
                modified: Some("2026-12-06T12:00:00Z".to_owned()),
            },
            nom_version: "1.0.0".to_owned(),
        };
        assert!(
            exact_limit.try_into_core().is_ok(),
            "entity with exactly MAX_WIRE_STMTS_PER_BLOCK Top-Level Blocks must succeed"
        );

        let blocks: Vec<NomBlockDto> = (0..=MAX_WIRE_STMTS_PER_BLOCK)
            .map(|index| NomBlockDto {
                attributes: BTreeMap::new(),
                children: Vec::new(),
                directive: "text".to_owned(),
                id: format!("b{index}"),
                modified: Some("2026-12-06T12:00:00Z".to_owned()),
            })
            .collect();
        let too_many_top_blocks = NomFileDto {
            deleted: Vec::new(),
            entity: NomEntityDto {
                attributes: BTreeMap::new(),
                blocks,
                directive: "document".to_owned(),
                fields: Vec::new(),
                id: "4bOaRd0001".to_owned(),
                modified: Some("2026-12-06T12:00:00Z".to_owned()),
            },
            nom_version: "1.0.0".to_owned(),
        };
        assert!(
            matches!(
                too_many_top_blocks.try_into_core(),
                Err(CoreError::NomBase(error)) if error.code == NomBaseErrorCode::LimitExceeded
            ),
            "entity with MAX_WIRE_STMTS_PER_BLOCK + 1 Top-Level Blocks must fail with LimitExceeded"
        );

        let combined_overflow = NomFileDto {
            deleted: Vec::new(),
            entity: NomEntityDto {
                attributes: BTreeMap::new(),
                blocks: (0..1_025)
                    .map(|index| NomBlockDto {
                        attributes: BTreeMap::new(),
                        children: Vec::new(),
                        directive: "text".to_owned(),
                        id: format!("b{index}"),
                        modified: Some("2026-12-06T12:00:00Z".to_owned()),
                    })
                    .collect(),
                directive: "document".to_owned(),
                fields: (0..1_025)
                    .map(|index| NomFieldDto {
                        arguments: vec![NomArgTokenDto::Bare("1".to_owned())],
                        name: format!("f{index}"),
                    })
                    .collect(),
                id: "4bOaRd0001".to_owned(),
                modified: Some("2026-12-06T12:00:00Z".to_owned()),
            },
            nom_version: "1.0.0".to_owned(),
        };
        assert!(
            matches!(
                combined_overflow.try_into_core(),
                Err(CoreError::NomBase(error)) if error.code == NomBaseErrorCode::LimitExceeded
            ),
            "entity with combined fields + blocks > MAX_WIRE_STMTS_PER_BLOCK must fail with LimitExceeded"
        );
    }

    #[test]
    fn nom_file_dto_round_trips_header_attributes_omits_empty_and_rejects_nested_or_excess_attrs() {
        let dto = NomFileDto {
            deleted: Vec::new(),
            entity: NomEntityDto {
                attributes: BTreeMap::from([("fixed".to_owned(), "all".to_owned())]),
                blocks: vec![NomBlockDto {
                    attributes: BTreeMap::from([("fixed".to_owned(), "top".to_owned())]),
                    children: vec![NomBlockMemberDto::SubBlock(NomBlockDto {
                        attributes: BTreeMap::new(),
                        children: Vec::new(),
                        directive: "item".to_owned(),
                        id: "s1".to_owned(),
                        modified: None,
                    })],
                    directive: "properties".to_owned(),
                    id: "p1".to_owned(),
                    modified: Some("2026-12-06T12:00:00Z".to_owned()),
                }],
                directive: "document".to_owned(),
                fields: Vec::new(),
                id: "4bOaRd0001".to_owned(),
                modified: Some("2026-12-06T12:00:00Z".to_owned()),
            },
            nom_version: "1.0.0".to_owned(),
        };

        let json = serde_json::to_string(&dto).expect("serialize dto");
        assert!(json.contains("\"attributes\":{\"fixed\":\"all\"}"));
        assert!(json.contains("\"attributes\":{\"fixed\":\"top\"}"));
        // Empty attributes on nested sub-block must be omitted for JSON compactness.
        assert!(!json.contains("\"attributes\":{}"));

        let decoded: NomFileDto = serde_json::from_str(&json).expect("deserialize dto");
        let core = decoded.try_into_core().expect("convert to core");
        assert_eq!(
            core.entity.attributes.get("fixed").map(String::as_str),
            Some("all")
        );
        assert_eq!(
            core.entity.blocks[0]
                .attributes
                .get("fixed")
                .map(String::as_str),
            Some("top")
        );

        let mut bad_nested = dto.clone();
        if let NomBlockMemberDto::SubBlock(sub_block) = &mut bad_nested.entity.blocks[0].children[0]
        {
            sub_block
                .attributes
                .insert("fixed".to_owned(), "top".to_owned());
        }
        assert!(matches!(
            bad_nested.try_into_core(),
            Err(CoreError::NomBase(error)) if error.code == NomBaseErrorCode::InvalidBlockHeader
        ));

        let mut too_many = dto;
        too_many.entity.attributes.clear();
        for index in 0..=MAX_WIRE_HEADER_ATTRS {
            too_many
                .entity
                .attributes
                .insert(format!("k{index}"), "1".to_owned());
        }
        assert!(matches!(
            too_many.try_into_core(),
            Err(CoreError::NomBase(error)) if error.code == NomBaseErrorCode::LimitExceeded
        ));
    }
}
