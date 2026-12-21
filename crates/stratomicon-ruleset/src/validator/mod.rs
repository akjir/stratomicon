// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Pure, read-only Layer 2 `STRAT-RULESET 0.5.0` validator (`STRAT-RULESET-013` to `STRAT-RULESET-015`).

mod context;
mod fields;
mod tree;

use stratomicon_library::nom_base::model::FileNode;

use crate::diagnostics::{EntityValidationStatus, ValidationReport};
use crate::registry::CompiledRegistry;
use crate::validator::tree::validate_matched_entity;

/// Evaluates a Layer-1-valid [`FileNode`] read-only against `registry` (`STRAT-RULESET-013` to `015`).
#[must_use]
pub fn validate(file_node: &FileNode, registry: &CompiledRegistry) -> ValidationReport {
    let entity = &file_node.entity;
    if entity.directive == "ruleset" {
        return ValidationReport {
            diagnostics: Vec::new(),
            entity_status: EntityValidationStatus::MetaRuleset,
            truncated: false,
        };
    }

    let Some(entity_rule) = registry.entity_rule(&entity.directive) else {
        return ValidationReport {
            diagnostics: Vec::new(),
            entity_status: EntityValidationStatus::UnrecognizedEntity,
            truncated: false,
        };
    };

    validate_matched_entity(entity, entity_rule, registry)
}
