// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Central vault content mutation pipeline ([`MutationCoordinator`]) enforcing fixed validation,
//! revision-check, persistence (`FileStore`), index-update (`IndexService`), and event-publication
//! (`EventBus`) stages.

mod coordinator;
mod entity_ops;
mod file_ops;
mod helpers;
mod history_ops;
mod patch_ops;
mod reconcile;
mod sync_ops;
mod types;

pub(crate) use self::coordinator::MutationCoordinator;
pub(crate) use self::helpers::{
    assemble_entity_detail, assemble_entity_detail_degraded, collect_ruleset_authoring_errors,
    has_live_duplicate_nom_on_disk, validate_layer1_for_path,
};
pub(crate) use self::patch_ops::PatchExecutionOptions;
pub(crate) use self::sync_ops::SyncWriteOutcome;
pub(crate) use self::types::MutationOrigin;
