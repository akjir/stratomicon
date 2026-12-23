// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Shared `.nom` Layer 1/Layer 2 validation and [`EntityDetail`] assembly helpers used by both
//! `MutationCoordinator` and read-only `DocumentService` operations.

use stratomicon_library::nom_base::{parse_nom_base_str, FileNode};
use stratomicon_ruleset::{
    check_ruleset, validate, CompileError, CompiledRegistry, EntityValidationStatus,
    ValidationReport,
};

use crate::error::CoreError;
use crate::nom::{
    build_nom_base_diagnostic, build_nom_diagnostic, find_entity_id_span,
    format_blocking_validation_detail, EntityDetail, NomDiagnostic,
};
use crate::revision::Revision;
use crate::runtime::RelativeNomPath;
use crate::storage::index::IndexService;

/// Builds a complete [`EntityDetail`] from a parsed [`FileNode`] by evaluating Layer 2 rulesets once.
///
/// # Errors
///
/// Returns [`CoreError::IndexFailure`] when backlink, outgoing-link, or stats queries fail.
pub(crate) fn assemble_entity_detail(
    index: &IndexService,
    relative_path: &RelativeNomPath,
    raw_nom: String,
    file: FileNode,
    registry: &CompiledRegistry,
) -> Result<EntityDetail, CoreError> {
    let validation = validate(&file, registry);
    assemble_entity_detail_with_validation(index, relative_path, raw_nom, file, validation)
}

/// Builds a complete [`EntityDetail`] reusing an already-computed Layer 2 [`ValidationReport`].
///
/// # Errors
///
/// Returns [`CoreError::IndexFailure`] when backlink, outgoing-link, or stats queries fail.
pub(crate) fn assemble_entity_detail_with_validation(
    index: &IndexService,
    relative_path: &RelativeNomPath,
    raw_nom: String,
    file: FileNode,
    validation: ValidationReport,
) -> Result<EntityDetail, CoreError> {
    let backlinks = index.get_backlinks(&file.entity.id)?;
    let outgoing_links = index.get_outgoing_links(&file.entity.id)?;
    let stats = index.get_stats()?;
    let ruleset_errors = collect_ruleset_authoring_errors(&file);
    let revision = Revision::from_bytes(raw_nom.as_bytes()).into_string();
    Ok(EntityDetail {
        backlinks,
        file,
        outgoing_links,
        raw_nom,
        relative_path: relative_path.as_str().to_owned(),
        revision,
        ruleset_errors,
        stats,
        title: relative_path.title().to_owned(),
        validation,
    })
}

/// Collects isolated `STRAT-RULESET 0.5.0` authoring errors when `file.entity.directive == "ruleset"`.
#[must_use]
pub(crate) fn collect_ruleset_authoring_errors(file: &FileNode) -> Vec<CompileError> {
    if file.entity.directive != "ruleset" {
        return Vec::new();
    }
    check_ruleset(file, None).err().unwrap_or_default()
}

/// Enforces structured write gating: validates once, rejects Layer 2 `Error` diagnostics when
/// `entity_status == Matched`, and returns the computed [`ValidationReport`].
///
/// # Errors
///
/// Returns [`CoreError::SchemaValidationFailed`] when a matched ruleset reports one or more errors.
pub(crate) fn enforce_structured_ruleset_validation(
    file: &FileNode,
    registry: &CompiledRegistry,
) -> Result<ValidationReport, CoreError> {
    let report = validate(file, registry);
    if matches!(report.entity_status, EntityValidationStatus::Matched { .. }) && report.has_errors()
    {
        return Err(CoreError::SchemaValidationFailed {
            detail: format_blocking_validation_detail(&report),
        });
    }
    Ok(report)
}

/// Validates raw `.nom` text against Layer 1 `NOM Base 1.0.0` and vault-wide entity ID uniqueness.
///
/// # Errors
///
/// Returns [`CoreError::IndexFailure`] if looking up existing indexed paths fails.
pub(crate) fn validate_layer1_for_path(
    index: &IndexService,
    relative_path: Option<&RelativeNomPath>,
    raw_source: &str,
) -> Result<Result<FileNode, NomDiagnostic>, CoreError> {
    let file = match parse_nom_base_str(raw_source) {
        Ok(parsed) => parsed,
        Err(nom_error) => return Ok(Err(build_nom_base_diagnostic(raw_source, &nom_error))),
    };

    if let Some(existing_path) = index.find_relative_path(&file.entity.id)? {
        let same_file = relative_path.is_some_and(|current| current == &existing_path);
        if !same_file {
            let id_span =
                find_entity_id_span(raw_source, file.entity.location().line, &file.entity.id);
            let diagnostic =
                build_nom_diagnostic(raw_source, &CoreError::DuplicateEntityId, id_span);
            return Ok(Err(diagnostic));
        }
    }
    Ok(Ok(file))
}
