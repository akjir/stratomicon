// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Entity-blind block- and field-level patch request/response contracts and pure AST
//! transformation helpers for `NOM Base 1.0.0` documents.

use std::collections::{BTreeMap, HashMap, HashSet};

use stratomicon_library::nom_base::model::{
    is_valid_header_attr_key, is_valid_header_attr_value, MAX_ARGS_PER_STMT, MAX_HEADER_ATTRS,
    MAX_HEADER_ATTR_VALUE_LENGTH, MAX_IDENTIFIER_LENGTH,
};
use stratomicon_library::nom_base::{
    ArgumentToken, BlockMember, BlockNode, FieldNode, FileNode, NomBaseError, NomBaseErrorCode,
};
use stratomicon_library::{
    generate_unique_block_id, is_valid_block_id, is_valid_directive_name, NomUtcTimestamp,
};
use stratomicon_ruleset::ValidationReport;

use crate::error::CoreError;
use crate::index_health::IndexHealthStatus;

/// Parameters for `CoreApi::append_block` appending a new Top-Level Block to an entity.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct AppendBlockRequest {
    /// New Top-Level Block specification (optional explicit ID; generated when omitted or empty).
    pub block: NewBlockInput,
    /// Optional active change group ID to associate this operation with.
    pub change_group_id: Option<String>,
    /// When `true`, runs Stage 1 + Stage 2 validation and OCC verification without modifying disk.
    pub dry_run: bool,
    /// Stable 10-character Base62 `<entity_id>` of the target entity.
    pub entity_id: String,
    /// Mandatory canonical `sha256:<64-lowercase-hex>` revision required for OCC verification.
    pub expected_revision: String,
}

/// Target destination for `CoreApi::move_block`.
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum BlockMoveTarget {
    /// Place the moved block immediately after the specified sibling Top-Level `<block_id>`.
    AfterBlockId(String),
    /// Place the moved block at the exact zero-based index inside `entity.blocks`.
    Position(usize),
}

/// Targeted partial update patch applied to one existing Top-Level Block by `CoreApi::update_block`.
#[derive(Clone, Debug, Default, Eq, PartialEq)]
pub struct BlockUpdatePatch {
    /// Optional replacement map of Top-Level Block header `key=value` attributes (`0..=16`).
    pub attributes: Option<BTreeMap<String, String>>,
    /// Optional replacement ordered child list (fields and nested sub-blocks).
    pub children: Option<Vec<BlockMember>>,
    /// Optional replacement `<block_directive>` name (preserves current directive when `None`).
    pub directive: Option<String>,
    /// Top-Level Block header attribute keys to remove while preserving untouched attributes.
    pub remove_attributes: Vec<String>,
    /// Direct child field names to remove from the block while leaving all other members intact.
    pub remove_fields: Vec<String>,
    /// Top-Level Block header attributes to insert or update in place.
    pub set_attributes: BTreeMap<String, String>,
    /// Direct child fields to insert or update in place (preserving sibling fields and sub-blocks).
    pub set_fields: Vec<FieldNode>,
}

/// Parameters for `CoreApi::delete_block` removing one Top-Level Block and recording its tombstone.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct DeleteBlockRequest {
    /// Stable Top-Level `<block_id>` to remove from `entity.blocks`.
    pub block_id: String,
    /// Optional active change group ID to associate this operation with.
    pub change_group_id: Option<String>,
    /// When `true`, runs Stage 1 + Stage 2 validation and OCC verification without modifying disk.
    pub dry_run: bool,
    /// Stable 10-character Base62 `<entity_id>` of the target entity.
    pub entity_id: String,
    /// Mandatory canonical `sha256:<64-lowercase-hex>` revision required for OCC verification.
    pub expected_revision: String,
}

/// Compact structured response returned by all seven block- and field-oriented entity mutations.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct EntityMutationResult {
    /// Updated, appended, inserted, or moved Top-Level Block (`None` for delete or field ops).
    pub affected_block: Option<BlockNode>,
    /// Affected Top-Level `<block_id>` for block operations (`None` for entity-field ops).
    pub affected_block_id: Option<String>,
    /// Resulting direct entity field for `set_entity_field` (`None` for block ops or removal).
    pub affected_field: Option<FieldNode>,
    /// Affected direct entity `<field_name>` for field operations (`None` for block ops).
    pub affected_field_name: Option<String>,
    /// Total number of Top-Level Blocks in the entity after the mutation.
    pub block_count: usize,
    /// Optional change group identifier under which this mutation was recorded.
    pub change_group_id: Option<String>,
    /// True when executed as a Stage 1 + Stage 2 dry-run preview with zero disk side effects.
    pub dry_run: bool,
    /// Stable 10-character Base62 `<entity_id>` of the mutated entity.
    pub entity_id: String,
    /// Consistency status of the disposable `SQLite` index after this operation.
    pub index_status: IndexHealthStatus,
    /// Entity UTC revision timestamp (`NOM-TYPE-001`) after `NOM Sync 1.0.0` reconciliation.
    pub modified: NomUtcTimestamp,
    /// Canonical operation name (`append_block`, `insert_block_after`, `update_block`, `move_block`,
    /// `delete_block`, `set_entity_field`, or `remove_entity_field`).
    pub operation: String,
    /// Canonical `sha256:<64-lowercase-hex>` revision observed before this mutation.
    pub previous_revision: String,
    /// Normalized vault-relative `.nom` file path.
    pub relative_path: String,
    /// Canonical `sha256:<64-lowercase-hex>` revision after this mutation (projected on `dry_run`).
    pub revision: String,
    /// Read-only Layer 2 `STRAT-RULESET 0.5.0` validation report for the resulting document.
    pub validation: ValidationReport,
}

/// Parameters for `CoreApi::insert_block_after` inserting a new Top-Level Block after an anchor.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct InsertBlockAfterRequest {
    /// Existing Top-Level `<block_id>` immediately after which the new block will be inserted.
    pub after_block_id: String,
    /// New Top-Level Block specification (optional explicit ID; generated when omitted or empty).
    pub block: NewBlockInput,
    /// Optional active change group ID to associate this operation with.
    pub change_group_id: Option<String>,
    /// When `true`, runs Stage 1 + Stage 2 validation and OCC verification without modifying disk.
    pub dry_run: bool,
    /// Stable 10-character Base62 `<entity_id>` of the target entity.
    pub entity_id: String,
    /// Mandatory canonical `sha256:<64-lowercase-hex>` revision required for OCC verification.
    pub expected_revision: String,
}

/// Parameters for `CoreApi::move_block` reordering one Top-Level Block deterministically.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct MoveBlockRequest {
    /// Existing Top-Level `<block_id>` to relocate.
    pub block_id: String,
    /// Optional active change group ID to associate this operation with.
    pub change_group_id: Option<String>,
    /// When `true`, runs Stage 1 + Stage 2 validation and OCC verification without modifying disk.
    pub dry_run: bool,
    /// Stable 10-character Base62 `<entity_id>` of the target entity.
    pub entity_id: String,
    /// Mandatory canonical `sha256:<64-lowercase-hex>` revision required for OCC verification.
    pub expected_revision: String,
    /// Destination placement (`Position(index)` or `AfterBlockId(anchor)`).
    pub target: BlockMoveTarget,
}

/// Input specification for creating a new Top-Level Block via `append_block` or `insert_block_after`.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct NewBlockInput {
    /// Optional rule-blind `key=value` Top-Level Block header attributes (`0..=16`).
    pub attributes: BTreeMap<String, String>,
    /// Ordered child fields and nested sub-blocks inside the new block.
    pub children: Vec<BlockMember>,
    /// Case-sensitive `<block_directive>` name (must satisfy `NOM-LEX-003` and not equal `"deleted"`).
    pub directive: String,
    /// Optional explicit safe-ASCII `<block_id>`. When `None` or empty, core generates a unique
    /// 6-character Base62 block ID avoiding live sibling blocks and active tombstones.
    pub id: Option<String>,
}

/// Parameters for `CoreApi::remove_entity_field` deleting one direct entity field.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct RemoveEntityFieldRequest {
    /// Optional active change group ID to associate this operation with.
    pub change_group_id: Option<String>,
    /// When `true`, runs Stage 1 + Stage 2 validation and OCC verification without modifying disk.
    pub dry_run: bool,
    /// Stable 10-character Base62 `<entity_id>` of the target entity.
    pub entity_id: String,
    /// Mandatory canonical `sha256:<64-lowercase-hex>` revision required for OCC verification.
    pub expected_revision: String,
    /// Direct entity `<field_name>` to remove.
    pub field: String,
}

/// Parameters for `CoreApi::set_entity_field` setting or replacing one direct entity field.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct SetEntityFieldRequest {
    /// Optional active change group ID to associate this operation with.
    pub change_group_id: Option<String>,
    /// When `true`, runs Stage 1 + Stage 2 validation and OCC verification without modifying disk.
    pub dry_run: bool,
    /// Stable 10-character Base62 `<entity_id>` of the target entity.
    pub entity_id: String,
    /// Mandatory canonical `sha256:<64-lowercase-hex>` revision required for OCC verification.
    pub expected_revision: String,
    /// Direct entity `<field_name>` to set or update.
    pub field: String,
    /// Non-empty ordered `NOM Base 1.0.0` field argument tokens (`1..=64`).
    pub value: Vec<ArgumentToken>,
}

/// Parameters for `CoreApi::update_block` patching one existing Top-Level Block in place.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct UpdateBlockRequest {
    /// Existing Top-Level `<block_id>` to update.
    pub block_id: String,
    /// Optional active change group ID to associate this operation with.
    pub change_group_id: Option<String>,
    /// Targeted field, child, or directive changes to apply to the block.
    pub changes: BlockUpdatePatch,
    /// When `true`, runs Stage 1 + Stage 2 validation and OCC verification without modifying disk.
    pub dry_run: bool,
    /// Stable 10-character Base62 `<entity_id>` of the target entity.
    pub entity_id: String,
    /// Mandatory canonical `sha256:<64-lowercase-hex>` revision required for OCC verification.
    pub expected_revision: String,
}

/// Internal classified patch command passed from [`crate::services::DocumentService`] into
/// [`crate::mutation::MutationCoordinator`].
#[derive(Clone, Debug)]
pub(crate) enum EntityPatchKind {
    /// Append a new Top-Level Block at the end of `entity.blocks`.
    AppendBlock { block: NewBlockInput },
    /// Remove an existing Top-Level Block by `<block_id>`.
    DeleteBlock { block_id: String },
    /// Insert a new Top-Level Block immediately after `after_block_id`.
    InsertBlockAfter {
        after_block_id: String,
        block: NewBlockInput,
    },
    /// Move an existing Top-Level Block deterministically.
    MoveBlock {
        block_id: String,
        target: BlockMoveTarget,
    },
    /// Remove a direct entity field by `<field_name>`.
    RemoveEntityField { field: String },
    /// Set or update a direct entity field.
    SetEntityField {
        field: String,
        value: Vec<ArgumentToken>,
    },
    /// Update fields, children, or directive of one existing Top-Level Block.
    UpdateBlock {
        block_id: String,
        changes: BlockUpdatePatch,
    },
}

impl EntityPatchKind {
    /// Returns the canonical `snake_case` operation identifier for logs, events, and responses.
    #[must_use]
    pub(crate) const fn operation_name(&self) -> &'static str {
        match self {
            Self::AppendBlock { .. } => "append_block",
            Self::DeleteBlock { .. } => "delete_block",
            Self::InsertBlockAfter { .. } => "insert_block_after",
            Self::MoveBlock { .. } => "move_block",
            Self::RemoveEntityField { .. } => "remove_entity_field",
            Self::SetEntityField { .. } => "set_entity_field",
            Self::UpdateBlock { .. } => "update_block",
        }
    }

    /// Returns the targeted block ID if statically known before applying the patch.
    #[must_use]
    pub(crate) fn requested_block_id(&self) -> Option<&str> {
        match self {
            Self::AppendBlock { block } | Self::InsertBlockAfter { block, .. } => {
                block.id.as_deref().filter(|id| !id.is_empty())
            }
            Self::DeleteBlock { block_id }
            | Self::MoveBlock { block_id, .. }
            | Self::UpdateBlock { block_id, .. } => Some(block_id.as_str()),
            Self::RemoveEntityField { .. } | Self::SetEntityField { .. } => None,
        }
    }

    /// Returns the targeted direct entity field name for entity-field operations.
    #[must_use]
    pub(crate) fn requested_field_name(&self) -> Option<&str> {
        match self {
            Self::RemoveEntityField { field } | Self::SetEntityField { field, .. } => {
                Some(field.as_str())
            }
            Self::AppendBlock { .. }
            | Self::DeleteBlock { .. }
            | Self::InsertBlockAfter { .. }
            | Self::MoveBlock { .. }
            | Self::UpdateBlock { .. } => None,
        }
    }
}

/// Output of applying one [`EntityPatchKind`] purely to an existing [`FileNode`] before
/// `NOM Sync 1.0.0` reconciliation.
pub(crate) struct AppliedEntityPatch {
    pub(crate) affected_block_id: Option<String>,
    pub(crate) affected_field_name: Option<String>,
    pub(crate) candidate: FileNode,
}

/// Validates static syntactic preconditions on `patch` before loading disk state.
///
/// # Errors
///
/// Returns [`CoreError`] when directives, identifiers, argument bounds, or patch payloads are invalid.
pub(crate) fn validate_patch_input(patch: &EntityPatchKind) -> Result<(), CoreError> {
    match patch {
        EntityPatchKind::AppendBlock { block } => validate_new_block_input(block),
        EntityPatchKind::DeleteBlock { block_id } => validate_existing_block_id(block_id),
        EntityPatchKind::InsertBlockAfter {
            after_block_id,
            block,
        } => {
            validate_existing_block_id(after_block_id)?;
            validate_new_block_input(block)
        }
        EntityPatchKind::MoveBlock { block_id, target } => {
            validate_existing_block_id(block_id)?;
            if let BlockMoveTarget::AfterBlockId(after_id) = target {
                validate_existing_block_id(after_id)?;
                if after_id == block_id {
                    return Err(CoreError::InvalidBlockPosition);
                }
            }
            Ok(())
        }
        EntityPatchKind::RemoveEntityField { field } => validate_field_name(field),
        EntityPatchKind::SetEntityField { field, value } => {
            validate_field_name(field)?;
            validate_field_arguments(value)
        }
        EntityPatchKind::UpdateBlock { block_id, changes } => {
            validate_existing_block_id(block_id)?;
            validate_block_update_patch(changes)
        }
    }
}

/// Applies `patch` purely to a clone of `existing`, preserving all untouched blocks, fields,
/// timestamps, and tombstones for subsequent `NOM Sync 1.0.0` reconciliation.
///
/// # Errors
///
/// Returns [`CoreError`] when target blocks/fields are missing, identifiers collide, or positions
/// are out of range.
pub(crate) fn apply_entity_patch(
    existing: &FileNode,
    patch: &EntityPatchKind,
) -> Result<AppliedEntityPatch, CoreError> {
    validate_patch_input(patch)?;
    let mut candidate = existing.clone();

    match patch {
        EntityPatchKind::AppendBlock { block } => {
            let new_block = materialize_new_block(existing, block)?;
            let block_id = new_block.id.clone();
            candidate.entity.blocks.push(new_block);
            Ok(AppliedEntityPatch {
                affected_block_id: Some(block_id),
                affected_field_name: None,
                candidate,
            })
        }
        EntityPatchKind::InsertBlockAfter {
            after_block_id,
            block,
        } => {
            let anchor_index = find_block_index(&candidate.entity.blocks, after_block_id)?;
            let new_block = materialize_new_block(existing, block)?;
            let block_id = new_block.id.clone();
            candidate.entity.blocks.insert(anchor_index + 1, new_block);
            Ok(AppliedEntityPatch {
                affected_block_id: Some(block_id),
                affected_field_name: None,
                candidate,
            })
        }
        EntityPatchKind::UpdateBlock { block_id, changes } => {
            let block_index = find_block_index(&candidate.entity.blocks, block_id)?;
            apply_block_patch(&mut candidate.entity.blocks[block_index], changes)?;
            Ok(AppliedEntityPatch {
                affected_block_id: Some(block_id.clone()),
                affected_field_name: None,
                candidate,
            })
        }
        EntityPatchKind::MoveBlock { block_id, target } => {
            let current_index = find_block_index(&candidate.entity.blocks, block_id)?;
            let target_index =
                resolve_move_target_index(&candidate.entity.blocks, current_index, target)?;
            let moved = candidate.entity.blocks.remove(current_index);
            candidate.entity.blocks.insert(target_index, moved);
            Ok(AppliedEntityPatch {
                affected_block_id: Some(block_id.clone()),
                affected_field_name: None,
                candidate,
            })
        }
        EntityPatchKind::DeleteBlock { block_id } => {
            let block_index = find_block_index(&candidate.entity.blocks, block_id)?;
            candidate.entity.blocks.remove(block_index);
            Ok(AppliedEntityPatch {
                affected_block_id: Some(block_id.clone()),
                affected_field_name: None,
                candidate,
            })
        }
        EntityPatchKind::SetEntityField { field, value } => {
            set_direct_entity_field(&mut candidate.entity.fields, field, value);
            Ok(AppliedEntityPatch {
                affected_block_id: None,
                affected_field_name: Some(field.clone()),
                candidate,
            })
        }
        EntityPatchKind::RemoveEntityField { field } => {
            let before = candidate.entity.fields.len();
            candidate.entity.fields.retain(|entry| entry.name != *field);
            if candidate.entity.fields.len() == before {
                return Err(CoreError::FieldNotFound);
            }
            Ok(AppliedEntityPatch {
                affected_block_id: None,
                affected_field_name: Some(field.clone()),
                candidate,
            })
        }
    }
}

/// Applies directive, header-attribute, child replacement, field removal, and field upsert updates
/// to `block`.
fn apply_block_patch(block: &mut BlockNode, changes: &BlockUpdatePatch) -> Result<(), CoreError> {
    if let Some(directive) = &changes.directive {
        directive.clone_into(&mut block.directive);
    }
    if let Some(attributes) = &changes.attributes {
        block.attributes.clone_from(attributes);
    }
    for key in &changes.remove_attributes {
        block.attributes.remove(key.as_str());
    }
    for (key, value) in &changes.set_attributes {
        block.attributes.insert(key.clone(), value.clone());
    }
    if block.attributes.len() > MAX_HEADER_ATTRS {
        return Err(CoreError::NomBase(NomBaseError::at_origin(
            NomBaseErrorCode::LimitExceeded,
        )));
    }
    if let Some(children) = &changes.children {
        block.children.clone_from(children);
    }
    if !changes.remove_fields.is_empty() {
        let removed: HashSet<&str> = changes.remove_fields.iter().map(String::as_str).collect();
        block.children.retain(|member| match member {
            BlockMember::Field(field) => !removed.contains(field.name.as_str()),
            BlockMember::SubBlock(_) => true,
        });
    }
    if !changes.set_fields.is_empty() {
        apply_block_set_fields(&mut block.children, &changes.set_fields);
    }
    Ok(())
}

/// Replaces or appends direct child fields inside `children`, supporting single and repeated names.
fn apply_block_set_fields(children: &mut Vec<BlockMember>, set_fields: &[FieldNode]) {
    let mut grouped: HashMap<&str, Vec<&FieldNode>> = HashMap::with_capacity(set_fields.len());
    let mut insertion_order: Vec<&str> = Vec::with_capacity(set_fields.len());
    for field in set_fields {
        let entry = grouped.entry(field.name.as_str()).or_default();
        if entry.is_empty() {
            insertion_order.push(field.name.as_str());
        }
        entry.push(field);
    }

    let mut replaced_names: HashSet<&str> = HashSet::with_capacity(grouped.len());
    let mut updated_children = Vec::with_capacity(children.len() + set_fields.len());
    for member in children.drain(..) {
        match member {
            BlockMember::Field(existing_field) => {
                if let Some((&key, replacements)) =
                    grouped.get_key_value(existing_field.name.as_str())
                {
                    if replaced_names.insert(key) {
                        for replacement in replacements {
                            updated_children.push(BlockMember::Field((*replacement).clone()));
                        }
                    }
                } else {
                    updated_children.push(BlockMember::Field(existing_field));
                }
            }
            BlockMember::SubBlock(sub_block) => {
                updated_children.push(BlockMember::SubBlock(sub_block));
            }
        }
    }

    for name in insertion_order {
        if !replaced_names.contains(name) {
            if let Some(additions) = grouped.get(name) {
                for addition in additions {
                    updated_children.push(BlockMember::Field((*addition).clone()));
                }
            }
        }
    }
    *children = updated_children;
}

/// Locates a Top-Level Block index by exact `<block_id>`.
fn find_block_index(blocks: &[BlockNode], block_id: &str) -> Result<usize, CoreError> {
    blocks
        .iter()
        .position(|block| block.id == block_id)
        .ok_or(CoreError::BlockNotFound)
}

/// Builds a new [`BlockNode`] with either a validated explicit ID or a freshly generated unique ID
/// avoiding live sibling blocks and active tombstones.
fn materialize_new_block(
    existing: &FileNode,
    input: &NewBlockInput,
) -> Result<BlockNode, CoreError> {
    let mut live_ids: HashSet<&str> = HashSet::with_capacity(existing.entity.blocks.len());
    for block in &existing.entity.blocks {
        live_ids.insert(block.id.as_str());
    }

    let block_id = if let Some(explicit_id) = input.id.as_deref().filter(|id| !id.is_empty()) {
        if live_ids.contains(explicit_id) {
            return Err(CoreError::NomBase(NomBaseError::at_origin(
                NomBaseErrorCode::DuplicateIdentifier,
            )));
        }
        explicit_id.to_owned()
    } else {
        let mut reserved_ids = live_ids;
        for tombstone in &existing.deleted {
            reserved_ids.insert(tombstone.block_id.as_str());
        }
        generate_unique_block_id(|candidate| reserved_ids.contains(candidate)).ok_or_else(|| {
            CoreError::NomBase(NomBaseError::at_origin(NomBaseErrorCode::LimitExceeded))
        })?
    };

    Ok(BlockNode {
        attributes: input.attributes.clone(),
        children: input.children.clone(),
        directive: input.directive.clone(),
        id: block_id,
        modified: None,
        span: None,
    })
}

/// Resolves the final insertion index after removing `current_index` from `blocks`.
fn resolve_move_target_index(
    blocks: &[BlockNode],
    current_index: usize,
    target: &BlockMoveTarget,
) -> Result<usize, CoreError> {
    match target {
        BlockMoveTarget::Position(target_pos) => {
            if *target_pos >= blocks.len() {
                return Err(CoreError::InvalidBlockPosition);
            }
            Ok(*target_pos)
        }
        BlockMoveTarget::AfterBlockId(after_id) => {
            let anchor_index = find_block_index(blocks, after_id)?;
            if anchor_index < current_index {
                Ok(anchor_index + 1)
            } else {
                Ok(anchor_index)
            }
        }
    }
}

/// Sets or updates a single direct entity field in place, removing extra duplicate entries of `field`.
fn set_direct_entity_field(fields: &mut Vec<FieldNode>, field: &str, value: &[ArgumentToken]) {
    let replacement = FieldNode {
        argument_spans: Vec::new(),
        arguments: value.to_vec(),
        name: field.to_owned(),
        span: None,
    };
    if let Some(first_index) = fields.iter().position(|entry| entry.name == field) {
        fields[first_index] = replacement;
        let mut seen_first = false;
        fields.retain(|entry| {
            if entry.name != field {
                return true;
            }
            if !seen_first {
                seen_first = true;
                return true;
            }
            false
        });
    } else {
        fields.push(replacement);
    }
}

/// Validates a [`BlockUpdatePatch`] for non-emptiness, valid directives, header attributes, and
/// bounded arguments.
fn validate_block_update_patch(changes: &BlockUpdatePatch) -> Result<(), CoreError> {
    let has_any_change = changes.attributes.is_some()
        || changes.directive.is_some()
        || changes.children.is_some()
        || !changes.remove_attributes.is_empty()
        || !changes.remove_fields.is_empty()
        || !changes.set_attributes.is_empty()
        || !changes.set_fields.is_empty();
    if !has_any_change {
        return Err(CoreError::InvalidBlockPatch);
    }
    if let Some(directive) = &changes.directive {
        if !is_valid_directive_name(directive) || directive == "deleted" {
            return Err(CoreError::InvalidIdentifier);
        }
    }
    if let Some(attributes) = &changes.attributes {
        validate_header_attr_map(attributes)?;
    }
    if changes.remove_attributes.len() > MAX_HEADER_ATTRS {
        return Err(CoreError::NomBase(NomBaseError::at_origin(
            NomBaseErrorCode::LimitExceeded,
        )));
    }
    for key in &changes.remove_attributes {
        validate_header_attr_key(key)?;
    }
    validate_header_attr_map(&changes.set_attributes)?;
    for name in &changes.remove_fields {
        validate_field_name(name)?;
    }
    for field in &changes.set_fields {
        validate_field_name(&field.name)?;
        validate_field_arguments(&field.arguments)?;
    }
    Ok(())
}

/// Validates a single `<attr-key>` against `NOM-LEX-003` length and character rules.
fn validate_header_attr_key(key: &str) -> Result<(), CoreError> {
    if key.len() > MAX_IDENTIFIER_LENGTH {
        return Err(CoreError::NomBase(NomBaseError::at_origin(
            NomBaseErrorCode::LimitExceeded,
        )));
    }
    if !is_valid_header_attr_key(key) {
        return Err(CoreError::NomBase(NomBaseError::at_origin(
            NomBaseErrorCode::InvalidBlockHeader,
        )));
    }
    Ok(())
}

/// Validates a map of `0..=MAX_HEADER_ATTRS` `<attr-key>=<attr-value>` header attributes.
fn validate_header_attr_map(attributes: &BTreeMap<String, String>) -> Result<(), CoreError> {
    if attributes.len() > MAX_HEADER_ATTRS {
        return Err(CoreError::NomBase(NomBaseError::at_origin(
            NomBaseErrorCode::LimitExceeded,
        )));
    }
    for (key, value) in attributes {
        validate_header_attr_key(key)?;
        if value.len() > MAX_HEADER_ATTR_VALUE_LENGTH {
            return Err(CoreError::NomBase(NomBaseError::at_origin(
                NomBaseErrorCode::LimitExceeded,
            )));
        }
        if !is_valid_header_attr_value(value) {
            return Err(CoreError::NomBase(NomBaseError::at_origin(
                NomBaseErrorCode::InvalidBlockHeader,
            )));
        }
    }
    Ok(())
}

/// Validates an existing target `<block_id>` syntax.
fn validate_existing_block_id(block_id: &str) -> Result<(), CoreError> {
    if !is_valid_block_id(block_id) {
        return Err(CoreError::InvalidIdentifier);
    }
    Ok(())
}

/// Validates field argument cardinality (`1..=MAX_ARGS_PER_STMT`).
fn validate_field_arguments(arguments: &[ArgumentToken]) -> Result<(), CoreError> {
    if arguments.is_empty() {
        return Err(CoreError::NomBase(NomBaseError::at_origin(
            NomBaseErrorCode::MissingDirectiveArgument,
        )));
    }
    if arguments.len() > MAX_ARGS_PER_STMT {
        return Err(CoreError::NomBase(NomBaseError::at_origin(
            NomBaseErrorCode::LimitExceeded,
        )));
    }
    Ok(())
}

/// Validates a `<field_name>` directive token.
fn validate_field_name(name: &str) -> Result<(), CoreError> {
    if !is_valid_directive_name(name) {
        return Err(CoreError::InvalidIdentifier);
    }
    Ok(())
}

/// Validates a [`NewBlockInput`] directive, optional explicit `<block_id>`, and header attributes.
fn validate_new_block_input(input: &NewBlockInput) -> Result<(), CoreError> {
    if !is_valid_directive_name(&input.directive) || input.directive == "deleted" {
        return Err(CoreError::InvalidIdentifier);
    }
    if let Some(explicit_id) = input.id.as_deref().filter(|id| !id.is_empty()) {
        if !is_valid_block_id(explicit_id) {
            return Err(CoreError::InvalidIdentifier);
        }
    }
    validate_header_attr_map(&input.attributes)?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use stratomicon_library::nom_base::{DeletedBlockRecord, EntityNode, NOM_BASE_VERSION};

    use super::*;

    fn sample_field(name: &str, value: &str) -> FieldNode {
        FieldNode {
            argument_spans: Vec::new(),
            arguments: vec![ArgumentToken::QuotedString(value.to_owned())],
            name: name.to_owned(),
            span: None,
        }
    }

    fn sample_block(id: &str, directive: &str, text: &str) -> BlockNode {
        BlockNode {
            attributes: BTreeMap::new(),
            children: vec![BlockMember::Field(sample_field("content", text))],
            directive: directive.to_owned(),
            id: id.to_owned(),
            modified: Some(
                NomUtcTimestamp::parse_strict("2026-12-01T10:00:00Z").expect("valid timestamp"),
            ),
            span: None,
        }
    }

    fn sample_file() -> FileNode {
        FileNode {
            deleted: vec![DeletedBlockRecord {
                block_id: "tomb01".to_owned(),
                deleted_at: NomUtcTimestamp::parse_strict("2026-12-01T09:00:00Z")
                    .expect("valid timestamp"),
            }],
            entity: EntityNode {
                attributes: BTreeMap::new(),
                blocks: vec![
                    sample_block("blk001", "text", "First"),
                    sample_block("blk002", "text", "Second"),
                    sample_block("blk003", "text", "Third"),
                ],
                directive: "document".to_owned(),
                fields: vec![sample_field("summary", "Initial")],
                id: "4wElC0mE1a".to_owned(),
                modified: NomUtcTimestamp::parse_strict("2026-12-01T10:00:00Z")
                    .expect("valid timestamp"),
                span: None,
            },
            nom_version: NOM_BASE_VERSION.to_owned(),
        }
    }

    #[test]
    fn append_and_insert_after_generate_or_validate_ids_and_preserve_siblings() {
        let base = sample_file();
        let appended = apply_entity_patch(
            &base,
            &EntityPatchKind::AppendBlock {
                block: NewBlockInput {
                    attributes: BTreeMap::new(),
                    children: vec![BlockMember::Field(sample_field("content", "Fourth"))],
                    directive: "text".to_owned(),
                    id: None,
                },
            },
        )
        .expect("append with generated id");
        let generated_id = appended
            .affected_block_id
            .expect("generated block id present");
        assert!(is_valid_block_id(&generated_id));
        assert_eq!(appended.candidate.entity.blocks.len(), 4);
        assert_eq!(appended.candidate.entity.blocks[3].id, generated_id);
        assert_eq!(appended.candidate.entity.blocks[0], base.entity.blocks[0]);

        let inserted = apply_entity_patch(
            &base,
            &EntityPatchKind::InsertBlockAfter {
                after_block_id: "blk001".to_owned(),
                block: NewBlockInput {
                    attributes: BTreeMap::new(),
                    children: vec![BlockMember::Field(sample_field("content", "Between"))],
                    directive: "text".to_owned(),
                    id: Some("blkMid".to_owned()),
                },
            },
        )
        .expect("insert after blk001");
        let ids: Vec<&str> = inserted
            .candidate
            .entity
            .blocks
            .iter()
            .map(|b| b.id.as_str())
            .collect();
        assert_eq!(ids, vec!["blk001", "blkMid", "blk002", "blk003"]);

        assert!(matches!(
            apply_entity_patch(
                &base,
                &EntityPatchKind::InsertBlockAfter {
                    after_block_id: "missing".to_owned(),
                    block: NewBlockInput {
                        attributes: BTreeMap::new(),
                        children: Vec::new(),
                        directive: "text".to_owned(),
                        id: None,
                    },
                }
            ),
            Err(CoreError::BlockNotFound)
        ));
    }

    #[test]
    fn move_block_supports_position_and_after_block_id_deterministically() {
        let base = sample_file();

        let moved_to_zero = apply_entity_patch(
            &base,
            &EntityPatchKind::MoveBlock {
                block_id: "blk003".to_owned(),
                target: BlockMoveTarget::Position(0),
            },
        )
        .expect("move blk003 to 0");
        let ids: Vec<&str> = moved_to_zero
            .candidate
            .entity
            .blocks
            .iter()
            .map(|b| b.id.as_str())
            .collect();
        assert_eq!(ids, vec!["blk003", "blk001", "blk002"]);

        let moved_after = apply_entity_patch(
            &base,
            &EntityPatchKind::MoveBlock {
                block_id: "blk001".to_owned(),
                target: BlockMoveTarget::AfterBlockId("blk002".to_owned()),
            },
        )
        .expect("move blk001 after blk002");
        let ids_after: Vec<&str> = moved_after
            .candidate
            .entity
            .blocks
            .iter()
            .map(|b| b.id.as_str())
            .collect();
        assert_eq!(ids_after, vec!["blk002", "blk001", "blk003"]);

        assert!(matches!(
            apply_entity_patch(
                &base,
                &EntityPatchKind::MoveBlock {
                    block_id: "blk001".to_owned(),
                    target: BlockMoveTarget::Position(9),
                }
            ),
            Err(CoreError::InvalidBlockPosition)
        ));
    }

    #[test]
    fn update_block_patches_fields_in_place_without_touching_siblings() {
        let mut base = sample_file();
        base.entity.blocks[1]
            .children
            .push(BlockMember::Field(sample_field("extra", "Keep")));

        let updated = apply_entity_patch(
            &base,
            &EntityPatchKind::UpdateBlock {
                block_id: "blk002".to_owned(),
                changes: BlockUpdatePatch {
                    set_fields: vec![
                        sample_field("content", "Updated second"),
                        sample_field("tone", "info"),
                    ],
                    ..BlockUpdatePatch::default()
                },
            },
        )
        .expect("update blk002");

        assert_eq!(updated.candidate.entity.blocks[0], base.entity.blocks[0]);
        assert_eq!(updated.candidate.entity.blocks[2], base.entity.blocks[2]);
        assert_eq!(updated.candidate.entity.blocks[1].children.len(), 3);
        assert_eq!(
            updated.candidate.entity.blocks[1].children[0],
            BlockMember::Field(sample_field("content", "Updated second"))
        );
        assert_eq!(
            updated.candidate.entity.blocks[1].children[1],
            BlockMember::Field(sample_field("extra", "Keep"))
        );
        assert_eq!(
            updated.candidate.entity.blocks[1].children[2],
            BlockMember::Field(sample_field("tone", "info"))
        );

        assert!(matches!(
            apply_entity_patch(
                &base,
                &EntityPatchKind::UpdateBlock {
                    block_id: "blk002".to_owned(),
                    changes: BlockUpdatePatch::default(),
                }
            ),
            Err(CoreError::InvalidBlockPatch)
        ));
    }

    #[test]
    fn set_and_remove_entity_field_modify_only_target_field() {
        let base = sample_file();
        let added = apply_entity_patch(
            &base,
            &EntityPatchKind::SetEntityField {
                field: "status".to_owned(),
                value: vec![ArgumentToken::BareWord("active".to_owned())],
            },
        )
        .expect("set status field");
        assert_eq!(added.candidate.entity.fields.len(), 2);
        assert_eq!(added.candidate.entity.fields[0].name, "summary");
        assert_eq!(added.candidate.entity.fields[1].name, "status");
        assert_eq!(added.candidate.entity.blocks, base.entity.blocks);

        let removed = apply_entity_patch(
            &added.candidate,
            &EntityPatchKind::RemoveEntityField {
                field: "status".to_owned(),
            },
        )
        .expect("remove status field");
        assert_eq!(removed.candidate.entity.fields.len(), 1);
        assert_eq!(removed.candidate.entity.fields[0].name, "summary");

        assert!(matches!(
            apply_entity_patch(
                &base,
                &EntityPatchKind::RemoveEntityField {
                    field: "nonexistent".to_owned(),
                }
            ),
            Err(CoreError::FieldNotFound)
        ));
    }

    #[test]
    fn block_patches_create_update_and_validate_header_attributes() {
        let base = sample_file();
        let appended = apply_entity_patch(
            &base,
            &EntityPatchKind::AppendBlock {
                block: NewBlockInput {
                    attributes: BTreeMap::from([("fixed".to_owned(), "bottom".to_owned())]),
                    children: vec![BlockMember::Field(sample_field("content", "Footer"))],
                    directive: "note".to_owned(),
                    id: Some("blk004".to_owned()),
                },
            },
        )
        .expect("append block with attrs");
        assert_eq!(
            appended.candidate.entity.blocks[3]
                .attributes
                .get("fixed")
                .map(String::as_str),
            Some("bottom")
        );

        let patched = apply_entity_patch(
            &appended.candidate,
            &EntityPatchKind::UpdateBlock {
                block_id: "blk004".to_owned(),
                changes: BlockUpdatePatch {
                    set_attributes: BTreeMap::from([("ext::pin".to_owned(), "1".to_owned())]),
                    ..BlockUpdatePatch::default()
                },
            },
        )
        .expect("set_attributes preserves existing attrs");
        assert_eq!(
            patched.candidate.entity.blocks[3].attributes,
            BTreeMap::from([
                ("ext::pin".to_owned(), "1".to_owned()),
                ("fixed".to_owned(), "bottom".to_owned()),
            ])
        );

        let removed = apply_entity_patch(
            &patched.candidate,
            &EntityPatchKind::UpdateBlock {
                block_id: "blk004".to_owned(),
                changes: BlockUpdatePatch {
                    remove_attributes: vec!["fixed".to_owned()],
                    ..BlockUpdatePatch::default()
                },
            },
        )
        .expect("remove_attributes removes only target key");
        assert_eq!(
            removed.candidate.entity.blocks[3].attributes,
            BTreeMap::from([("ext::pin".to_owned(), "1".to_owned())])
        );

        let replaced = apply_entity_patch(
            &removed.candidate,
            &EntityPatchKind::UpdateBlock {
                block_id: "blk004".to_owned(),
                changes: BlockUpdatePatch {
                    attributes: Some(BTreeMap::new()),
                    ..BlockUpdatePatch::default()
                },
            },
        )
        .expect("empty replacement clears all attributes");
        assert!(replaced.candidate.entity.blocks[3].attributes.is_empty());

        let invalid_attr = apply_entity_patch(
            &base,
            &EntityPatchKind::UpdateBlock {
                block_id: "blk001".to_owned(),
                changes: BlockUpdatePatch {
                    set_attributes: BTreeMap::from([("BadKey".to_owned(), "1".to_owned())]),
                    ..BlockUpdatePatch::default()
                },
            },
        );
        assert!(matches!(
            invalid_attr,
            Err(CoreError::NomBase(error)) if error.code == NomBaseErrorCode::InvalidBlockHeader
        ));

        let full_attrs: BTreeMap<String, String> = (0..MAX_HEADER_ATTRS)
            .map(|index| (format!("k{index}"), "1".to_owned()))
            .collect();
        let filled = apply_entity_patch(
            &base,
            &EntityPatchKind::UpdateBlock {
                block_id: "blk001".to_owned(),
                changes: BlockUpdatePatch {
                    attributes: Some(full_attrs),
                    ..BlockUpdatePatch::default()
                },
            },
        )
        .expect("setting exact MAX_HEADER_ATTRS must succeed");
        assert_eq!(
            filled.candidate.entity.blocks[0].attributes.len(),
            MAX_HEADER_ATTRS
        );

        let overflow = apply_entity_patch(
            &filled.candidate,
            &EntityPatchKind::UpdateBlock {
                block_id: "blk001".to_owned(),
                changes: BlockUpdatePatch {
                    set_attributes: BTreeMap::from([("k_extra".to_owned(), "1".to_owned())]),
                    ..BlockUpdatePatch::default()
                },
            },
        );
        assert!(matches!(
            overflow,
            Err(CoreError::NomBase(error)) if error.code == NomBaseErrorCode::LimitExceeded
        ));

        let swap_at_cap = apply_entity_patch(
            &filled.candidate,
            &EntityPatchKind::UpdateBlock {
                block_id: "blk001".to_owned(),
                changes: BlockUpdatePatch {
                    remove_attributes: vec!["k0".to_owned()],
                    set_attributes: BTreeMap::from([("k_extra".to_owned(), "2".to_owned())]),
                    ..BlockUpdatePatch::default()
                },
            },
        )
        .expect("removing one key while setting one new key at cap must succeed");
        assert_eq!(
            swap_at_cap.candidate.entity.blocks[0].attributes.len(),
            MAX_HEADER_ATTRS
        );
        assert_eq!(
            swap_at_cap.candidate.entity.blocks[0]
                .attributes
                .get("k_extra")
                .map(String::as_str),
            Some("2")
        );

        let too_many_removals = apply_entity_patch(
            &base,
            &EntityPatchKind::UpdateBlock {
                block_id: "blk001".to_owned(),
                changes: BlockUpdatePatch {
                    remove_attributes: (0..=MAX_HEADER_ATTRS)
                        .map(|index| format!("k{index}"))
                        .collect(),
                    ..BlockUpdatePatch::default()
                },
            },
        );
        assert!(matches!(
            too_many_removals,
            Err(CoreError::NomBase(error)) if error.code == NomBaseErrorCode::LimitExceeded
        ));

        let invalid_remove_key = apply_entity_patch(
            &base,
            &EntityPatchKind::UpdateBlock {
                block_id: "blk001".to_owned(),
                changes: BlockUpdatePatch {
                    remove_attributes: vec!["BadKey".to_owned()],
                    ..BlockUpdatePatch::default()
                },
            },
        );
        assert!(matches!(
            invalid_remove_key,
            Err(CoreError::NomBase(error)) if error.code == NomBaseErrorCode::InvalidBlockHeader
        ));
    }
}
