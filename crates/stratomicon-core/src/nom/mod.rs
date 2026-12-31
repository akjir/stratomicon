// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Universal `NOM Base 1.0.0` data models, inline interlinks, diagnostics, and sync reconciliation.

mod diagnostic;
mod inline;
mod model;
mod patch;
mod sync;

pub use self::diagnostic::NomDiagnostic;
pub use self::model::{
    ArgumentToken, BacklinkEntry, BlockMember, BlockNode, CreateEntityRequest, DeletedBlockRecord,
    EntityDetail, EntityLink, EntityNode, EntitySummary, FieldNode, FileNode, IndexStats, LinkKind,
    OutgoingLinkEntry, RawNomSaveResult, RawNomValidation,
};
pub use self::patch::{
    AppendBlockRequest, BlockMoveTarget, BlockUpdatePatch, DeleteBlockRequest,
    EntityMutationResult, InsertBlockAfterRequest, MoveBlockRequest, NewBlockInput,
    RemoveEntityFieldRequest, SetEntityFieldRequest, UpdateBlockRequest,
};
pub use self::sync::{DEFAULT_TOMBSTONE_RETENTION_DAYS, MAX_TOMBSTONE_RETENTION_DAYS};

pub(crate) use self::diagnostic::{
    build_nom_base_diagnostic, build_nom_diagnostic, find_entity_id_span,
};
pub(crate) use self::inline::{extract_plain_text_and_links_into, InlineLink};
pub(crate) use self::model::format_blocking_validation_detail;
pub(crate) use self::patch::{apply_entity_patch, validate_patch_input, EntityPatchKind};
pub(crate) use self::sync::{format_nom_base_source, reconcile_local_save};
