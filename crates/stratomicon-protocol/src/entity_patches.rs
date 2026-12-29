// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Entity-blind wire DTOs for block- and field-oriented `.nom` entity mutations (`append_block`,
//! `insert_block_after`, `update_block`, `move_block`, `delete_block`, `set_entity_field`,
//! `remove_entity_field`).

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};
use stratomicon_core::{
    AppendBlockRequest, BlockMoveTarget, BlockUpdatePatch, CoreError, DeleteBlockRequest,
    EntityMutationResult, InsertBlockAfterRequest, MoveBlockRequest, NewBlockInput,
    RemoveEntityFieldRequest, SetEntityFieldRequest, UpdateBlockRequest,
};

use crate::nom_ast::{self, NomArgTokenDto, NomBlockDto, NomBlockMemberDto, NomFieldDto};
use crate::ruleset_validation::ValidationReportDto;

/// Request DTO for `append_block`.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AppendBlockRequestDto {
    /// New Top-Level Block specification (optional explicit ID; generated when omitted or empty).
    pub block: NewBlockInputDto,
    /// Optional active change group identifier.
    #[serde(default)]
    pub change_group_id: Option<String>,
    /// When `true`, executes Stage 1 + Stage 2 preview only without modifying disk.
    #[serde(default)]
    pub dry_run: bool,
    /// Target 10-character Base62 `<entity_id>`.
    pub entity_id: String,
    /// Mandatory canonical `sha256:<64-lowercase-hex>` revision required for OCC.
    pub expected_revision: String,
}

impl AppendBlockRequestDto {
    /// Converts this wire request into a bounded core [`AppendBlockRequest`].
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when nested block children or field arguments exceed Layer 1 bounds.
    pub fn try_into_core(self) -> Result<AppendBlockRequest, CoreError> {
        Ok(AppendBlockRequest {
            block: self.block.try_into_core()?,
            change_group_id: self.change_group_id,
            dry_run: self.dry_run,
            entity_id: self.entity_id,
            expected_revision: self.expected_revision,
        })
    }
}

/// Wire DTO describing targeted partial updates applied to one Top-Level Block by `update_block`.
#[derive(Clone, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BlockUpdatePatchDto {
    /// Optional replacement map of Top-Level Block header `key=value` attributes (`0..=16`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub attributes: Option<BTreeMap<String, String>>,
    /// Optional replacement ordered child list (fields and nested sub-blocks).
    #[serde(default)]
    pub children: Option<Vec<NomBlockMemberDto>>,
    /// Optional replacement `<block_directive>` name.
    #[serde(default)]
    pub directive: Option<String>,
    /// Top-Level Block header attribute keys to remove in place.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub remove_attributes: Vec<String>,
    /// Direct child field names to remove from the block.
    #[serde(default)]
    pub remove_fields: Vec<String>,
    /// Top-Level Block header attributes to insert or update in place.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub set_attributes: BTreeMap<String, String>,
    /// Direct child fields to set or update in place.
    #[serde(default)]
    pub set_fields: Vec<NomFieldDto>,
}

impl BlockUpdatePatchDto {
    /// Converts this wire patch into a bounded core [`BlockUpdatePatch`].
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when child sub-blocks, header attributes, field removals, or field arguments violate Layer 1 bounds.
    pub fn try_into_core(self) -> Result<BlockUpdatePatch, CoreError> {
        if let Some(ref attributes) = self.attributes {
            nom_ast::validate_wire_header_attributes(attributes, true)?;
        }
        nom_ast::validate_wire_remove_attributes(&self.remove_attributes)?;
        nom_ast::validate_wire_header_attributes(&self.set_attributes, true)?;
        nom_ast::validate_wire_remove_fields(&self.remove_fields)?;
        let children = match self.children {
            Some(items) => Some(nom_ast::convert_wire_block_children(items)?),
            None => None,
        };
        let set_fields = nom_ast::convert_wire_fields(self.set_fields)?;
        Ok(BlockUpdatePatch {
            attributes: self.attributes,
            children,
            directive: self.directive,
            remove_attributes: self.remove_attributes,
            remove_fields: self.remove_fields,
            set_attributes: self.set_attributes,
            set_fields,
        })
    }
}

/// Request DTO for `delete_block`.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DeleteBlockRequestDto {
    /// Target Top-Level `<block_id>` to remove and record as a `NOM Sync 1.0.0` tombstone.
    pub block_id: String,
    /// Optional active change group identifier.
    #[serde(default)]
    pub change_group_id: Option<String>,
    /// When `true`, executes Stage 1 + Stage 2 preview only without modifying disk.
    #[serde(default)]
    pub dry_run: bool,
    /// Target 10-character Base62 `<entity_id>`.
    pub entity_id: String,
    /// Mandatory canonical `sha256:<64-lowercase-hex>` revision required for OCC.
    pub expected_revision: String,
}

impl From<DeleteBlockRequestDto> for DeleteBlockRequest {
    fn from(dto: DeleteBlockRequestDto) -> Self {
        Self {
            block_id: dto.block_id,
            change_group_id: dto.change_group_id,
            dry_run: dto.dry_run,
            entity_id: dto.entity_id,
            expected_revision: dto.expected_revision,
        }
    }
}

/// Compact wire response DTO returned by all seven block- and field-oriented entity mutations.
#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EntityMutationResultDto {
    /// Resulting affected Top-Level Block (`None` on `delete_block` or entity-field operations).
    pub affected_block: Option<NomBlockDto>,
    /// Affected Top-Level `<block_id>` for block operations (`None` for entity-field operations).
    pub affected_block_id: Option<String>,
    /// Resulting direct entity field for `set_entity_field` (`None` on removal or block operations).
    pub affected_field: Option<NomFieldDto>,
    /// Affected direct entity `<field_name>` for field operations (`None` for block operations).
    pub affected_field_name: Option<String>,
    /// Total Top-Level Blocks in the entity after the mutation.
    pub block_count: usize,
    /// Optional change group identifier this operation was recorded under.
    pub change_group_id: Option<String>,
    /// True when executed in Stage 1 + Stage 2 dry-run preview mode with zero disk changes.
    pub dry_run: bool,
    /// Target 10-character Base62 `<entity_id>`.
    pub entity_id: String,
    /// Consistency status of the disposable `SQLite` index (`"current"`, `"dirty"`, `"rebuilding"`, `"degraded"`).
    pub index_status: &'static str,
    /// Entity UTC revision timestamp (`YYYY-MM-DDTHH:MM:SSZ`).
    pub modified: String,
    /// Canonical operation identifier (`append_block`, `insert_block_after`, `update_block`,
    /// `move_block`, `delete_block`, `set_entity_field`, or `remove_entity_field`).
    pub operation: String,
    /// Canonical `sha256:<64-lowercase-hex>` revision before this mutation.
    pub previous_revision: String,
    /// Normalized vault-relative `.nom` file path.
    pub relative_path: String,
    /// Canonical `sha256:<64-lowercase-hex>` revision after this mutation (projected on dry-run).
    pub revision: String,
    /// Read-only Layer 2 `STRAT-RULESET 0.5.0` validation report.
    pub validation: ValidationReportDto,
}

impl From<EntityMutationResult> for EntityMutationResultDto {
    fn from(result: EntityMutationResult) -> Self {
        Self {
            affected_block: result.affected_block.map(NomBlockDto::from),
            affected_block_id: result.affected_block_id,
            affected_field: result.affected_field.map(NomFieldDto::from),
            affected_field_name: result.affected_field_name,
            block_count: result.block_count,
            change_group_id: result.change_group_id,
            dry_run: result.dry_run,
            entity_id: result.entity_id,
            index_status: result.index_status.as_str(),
            modified: result.modified.to_string(),
            operation: result.operation,
            previous_revision: result.previous_revision,
            relative_path: result.relative_path,
            revision: result.revision,
            validation: ValidationReportDto::from(result.validation),
        }
    }
}

/// Request DTO for `insert_block_after`.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InsertBlockAfterRequestDto {
    /// Existing Top-Level `<block_id>` after which the new block will be inserted.
    pub after_block_id: String,
    /// New Top-Level Block specification (optional explicit ID; generated when omitted or empty).
    pub block: NewBlockInputDto,
    /// Optional active change group identifier.
    #[serde(default)]
    pub change_group_id: Option<String>,
    /// When `true`, executes Stage 1 + Stage 2 preview only without modifying disk.
    #[serde(default)]
    pub dry_run: bool,
    /// Target 10-character Base62 `<entity_id>`.
    pub entity_id: String,
    /// Mandatory canonical `sha256:<64-lowercase-hex>` revision required for OCC.
    pub expected_revision: String,
}

impl InsertBlockAfterRequestDto {
    /// Converts this wire request into a bounded core [`InsertBlockAfterRequest`].
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when nested block children or field arguments exceed Layer 1 bounds.
    pub fn try_into_core(self) -> Result<InsertBlockAfterRequest, CoreError> {
        Ok(InsertBlockAfterRequest {
            after_block_id: self.after_block_id,
            block: self.block.try_into_core()?,
            change_group_id: self.change_group_id,
            dry_run: self.dry_run,
            entity_id: self.entity_id,
            expected_revision: self.expected_revision,
        })
    }
}

/// Request DTO for `move_block`.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MoveBlockRequestDto {
    /// Optional sibling `<block_id>` after which to place `block_id` (mutually exclusive with `target_position`).
    #[serde(default)]
    pub after_block_id: Option<String>,
    /// Existing Top-Level `<block_id>` to move.
    pub block_id: String,
    /// Optional active change group identifier.
    #[serde(default)]
    pub change_group_id: Option<String>,
    /// When `true`, executes Stage 1 + Stage 2 preview only without modifying disk.
    #[serde(default)]
    pub dry_run: bool,
    /// Target 10-character Base62 `<entity_id>`.
    pub entity_id: String,
    /// Mandatory canonical `sha256:<64-lowercase-hex>` revision required for OCC.
    pub expected_revision: String,
    /// Optional zero-based target index in `entity.blocks` (mutually exclusive with `after_block_id`).
    #[serde(default)]
    pub target_position: Option<usize>,
}

impl MoveBlockRequestDto {
    /// Converts this wire request into a core [`MoveBlockRequest`], requiring exactly one target specifier.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::InvalidBlockPosition`] if neither or both of `after_block_id` and
    /// `target_position` are provided.
    pub fn try_into_core(self) -> Result<MoveBlockRequest, CoreError> {
        let target = match (self.after_block_id, self.target_position) {
            (Some(after_id), None) => BlockMoveTarget::AfterBlockId(after_id),
            (None, Some(position)) => BlockMoveTarget::Position(position),
            _ => return Err(CoreError::InvalidBlockPosition),
        };
        Ok(MoveBlockRequest {
            block_id: self.block_id,
            change_group_id: self.change_group_id,
            dry_run: self.dry_run,
            entity_id: self.entity_id,
            expected_revision: self.expected_revision,
            target,
        })
    }
}

/// Wire input specification for a newly appended or inserted Top-Level Block.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NewBlockInputDto {
    /// Optional rule-blind `key=value` Top-Level Block header attributes (`0..=16`).
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub attributes: BTreeMap<String, String>,
    /// Ordered child fields and nested sub-blocks inside the new block.
    #[serde(default)]
    pub children: Vec<NomBlockMemberDto>,
    /// Block `<directive_name>`.
    pub directive: String,
    /// Optional explicit `<block_id>`; generated automatically when omitted or empty.
    #[serde(default)]
    pub id: Option<String>,
}

impl NewBlockInputDto {
    /// Converts this wire input into a bounded core [`NewBlockInput`].
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when nested block children, header attributes, or field arguments exceed Layer 1 bounds.
    pub fn try_into_core(self) -> Result<NewBlockInput, CoreError> {
        nom_ast::validate_wire_header_attributes(&self.attributes, true)?;
        let children = nom_ast::convert_wire_block_children(self.children)?;
        Ok(NewBlockInput {
            attributes: self.attributes,
            children,
            directive: self.directive,
            id: self.id,
        })
    }
}

/// Request DTO for `remove_entity_field`.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoveEntityFieldRequestDto {
    /// Optional active change group identifier.
    #[serde(default)]
    pub change_group_id: Option<String>,
    /// When `true`, executes Stage 1 + Stage 2 preview only without modifying disk.
    #[serde(default)]
    pub dry_run: bool,
    /// Target 10-character Base62 `<entity_id>`.
    pub entity_id: String,
    /// Mandatory canonical `sha256:<64-lowercase-hex>` revision required for OCC.
    pub expected_revision: String,
    /// Direct entity `<field_name>` to remove.
    pub field: String,
}

impl From<RemoveEntityFieldRequestDto> for RemoveEntityFieldRequest {
    fn from(dto: RemoveEntityFieldRequestDto) -> Self {
        Self {
            change_group_id: dto.change_group_id,
            dry_run: dto.dry_run,
            entity_id: dto.entity_id,
            expected_revision: dto.expected_revision,
            field: dto.field,
        }
    }
}

/// Request DTO for `set_entity_field`.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SetEntityFieldRequestDto {
    /// Optional active change group identifier.
    #[serde(default)]
    pub change_group_id: Option<String>,
    /// When `true`, executes Stage 1 + Stage 2 preview only without modifying disk.
    #[serde(default)]
    pub dry_run: bool,
    /// Target 10-character Base62 `<entity_id>`.
    pub entity_id: String,
    /// Mandatory canonical `sha256:<64-lowercase-hex>` revision required for OCC.
    pub expected_revision: String,
    /// Direct entity `<field_name>` to set or replace.
    pub field: String,
    /// Non-empty ordered Layer 1 argument tokens (`1..=64`).
    pub value: Vec<NomArgTokenDto>,
}

impl SetEntityFieldRequestDto {
    /// Converts this wire request into a bounded core [`SetEntityFieldRequest`].
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when `value` is empty or exceeds `MAX_ARGS_PER_STMT`.
    pub fn try_into_core(self) -> Result<SetEntityFieldRequest, CoreError> {
        let value = nom_ast::convert_wire_arguments(self.value)?;
        Ok(SetEntityFieldRequest {
            change_group_id: self.change_group_id,
            dry_run: self.dry_run,
            entity_id: self.entity_id,
            expected_revision: self.expected_revision,
            field: self.field,
            value,
        })
    }
}

/// Request DTO for `update_block`.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateBlockRequestDto {
    /// Target Top-Level `<block_id>` to update.
    pub block_id: String,
    /// Optional active change group identifier.
    #[serde(default)]
    pub change_group_id: Option<String>,
    /// Partial directive, child, or field updates to apply.
    pub changes: BlockUpdatePatchDto,
    /// When `true`, executes Stage 1 + Stage 2 preview only without modifying disk.
    #[serde(default)]
    pub dry_run: bool,
    /// Target 10-character Base62 `<entity_id>`.
    pub entity_id: String,
    /// Mandatory canonical `sha256:<64-lowercase-hex>` revision required for OCC.
    pub expected_revision: String,
}

impl UpdateBlockRequestDto {
    /// Converts this wire request into a bounded core [`UpdateBlockRequest`].
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when nested children or field arguments exceed Layer 1 bounds.
    pub fn try_into_core(self) -> Result<UpdateBlockRequest, CoreError> {
        Ok(UpdateBlockRequest {
            block_id: self.block_id,
            change_group_id: self.change_group_id,
            changes: self.changes.try_into_core()?,
            dry_run: self.dry_run,
            entity_id: self.entity_id,
            expected_revision: self.expected_revision,
        })
    }
}

#[cfg(test)]
mod tests {
    use stratomicon_core::{MutationSource, NomBaseErrorCode, RuntimeMode};

    use crate::{CoreBridge, CoreBridgeError};

    use super::*;

    #[test]
    fn block_update_patch_dto_enforces_max_wire_stmts_bound_on_remove_fields_before_locking() {
        let exact_limit = BlockUpdatePatchDto {
            remove_fields: vec!["body".to_owned(); 2_048],
            ..BlockUpdatePatchDto::default()
        };
        assert!(
            exact_limit.try_into_core().is_ok(),
            "2048 remove_fields entries at NOM-VAL-002 bound must convert"
        );

        let oversized_patch = BlockUpdatePatchDto {
            remove_fields: vec!["body".to_owned(); 2_049],
            ..BlockUpdatePatchDto::default()
        };
        assert!(
            matches!(
                oversized_patch.clone().try_into_core(),
                Err(CoreError::NomBase(error)) if error.code == NomBaseErrorCode::LimitExceeded
            ),
            "remove_fields exceeding MAX_WIRE_STMTS_PER_BLOCK must fail with LimitExceeded"
        );

        let bridge = CoreBridge::new(RuntimeMode::LocalVault, MutationSource::Api);
        let outcome =
            bridge.update_block(UpdateBlockRequestDto {
                block_id: "blk001".to_owned(),
                change_group_id: None,
                changes: oversized_patch,
                dry_run: false,
                entity_id: "4wElC0mE1a".to_owned(),
                expected_revision:
                    "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
                        .to_owned(),
            });
        assert!(
            matches!(
                outcome,
                Err(CoreBridgeError::Core(CoreError::NomBase(error)))
                    if error.code == NomBaseErrorCode::LimitExceeded
            ),
            "CoreBridge::update_block must reject oversized remove_fields before locking CoreApi"
        );
    }
}
