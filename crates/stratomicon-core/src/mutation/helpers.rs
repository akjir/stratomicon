// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Shared `.nom` Layer 1/Layer 2 validation and [`EntityDetail`] assembly helpers used by both
//! `MutationCoordinator` and read-only `DocumentService` operations.

use std::path::{Path, PathBuf};

use stratomicon_library::nom_base::{parse_nom_base_str, FileNode};
use stratomicon_ruleset::{
    check_ruleset, validate, CompileError, CompiledRegistry, EntityValidationStatus,
    ValidationReport,
};

use crate::error::CoreError;
use crate::index_health::IndexHealthStatus;
use crate::logging::{LogLevel, LogSource, LogSubsystem};
use crate::nom::{
    build_nom_base_diagnostic, build_nom_diagnostic, find_entity_id_span,
    format_blocking_validation_detail, EntityDetail, IndexStats, NomDiagnostic,
};
use crate::revision::Revision;
use crate::runtime::{RelativeNomPath, RelativeVaultPath};
use crate::services::telemetry::EventLogSink;
use crate::storage::files::FileStore;
use crate::storage::index::IndexService;

/// Sanitized companion `.xmp` sidecar failure recorded during Stage 3 and logged in Stage 5.
pub(crate) struct SidecarIoFailure {
    pub(crate) error_code: &'static str,
    pub(crate) message: String,
    pub(crate) operation: &'static str,
    pub(crate) path: String,
}

impl SidecarIoFailure {
    /// Constructs a sanitized [`SidecarIoFailure`] from a [`CoreError`].
    #[must_use]
    pub(crate) fn from_error(operation: &'static str, path: &str, error: &CoreError) -> Self {
        Self {
            error_code: error.code(),
            message: error.public_message().to_owned(),
            operation,
            path: path.to_owned(),
        }
    }
}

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
    let index_status = stats.index_status;
    let ruleset_errors = collect_ruleset_authoring_errors(&file);
    let revision = Revision::from_bytes(raw_nom.as_bytes()).into_string();
    Ok(EntityDetail {
        backlinks,
        file,
        index_status,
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

/// Builds an [`EntityDetail`] strictly from committed `.nom` source and Layer 2 validation when
/// `SQLite` is dirty or degraded and link/stats queries cannot execute.
#[must_use]
pub(crate) fn assemble_entity_detail_degraded(
    relative_path: &RelativeNomPath,
    raw_nom: String,
    file: FileNode,
    validation: ValidationReport,
    index_status: IndexHealthStatus,
) -> EntityDetail {
    let revision = Revision::from_bytes(raw_nom.as_bytes()).into_string();
    assemble_entity_detail_degraded_with_revision(
        relative_path,
        raw_nom,
        revision,
        file,
        validation,
        index_status,
    )
}

/// Builds a degraded [`EntityDetail`] reusing an already-computed canonical content `revision`.
#[must_use]
pub(crate) fn assemble_entity_detail_degraded_with_revision(
    relative_path: &RelativeNomPath,
    raw_nom: String,
    revision: String,
    file: FileNode,
    validation: ValidationReport,
    index_status: IndexHealthStatus,
) -> EntityDetail {
    let ruleset_errors = collect_ruleset_authoring_errors(&file);
    EntityDetail {
        backlinks: Vec::new(),
        file,
        index_status,
        outgoing_links: Vec::new(),
        raw_nom,
        relative_path: relative_path.as_str().to_owned(),
        revision,
        ruleset_errors,
        stats: IndexStats {
            index_status,
            ..IndexStats::default()
        },
        title: relative_path.title().to_owned(),
        validation,
    }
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

/// Canonicalizes any existing ancestor directory segments of `target_path` to match their
/// true on-disk casing on case-insensitive filesystems (`Windows NTFS`, `Android FUSE/exFAT`).
///
/// # Errors
///
/// Returns [`CoreError::InvalidRelativeNomPath`] if the canonicalized path fails validation.
pub(super) fn canonicalize_target_nom_parent(
    files: &FileStore,
    target_path: &RelativeNomPath,
) -> Result<RelativeNomPath, CoreError> {
    let resolved = files.canonicalize_existing_target_parent_path(target_path.as_str());
    if resolved == target_path.as_str() {
        return Ok(target_path.clone());
    }
    RelativeNomPath::parse(&resolved)
}

/// Canonicalizes any existing ancestor directory segments of `target_path` to match their
/// true on-disk casing on case-insensitive filesystems (`Windows NTFS`, `Android FUSE/exFAT`).
///
/// # Errors
///
/// Returns [`CoreError::InvalidRelativeVaultPath`] if the canonicalized path fails validation.
pub(super) fn canonicalize_target_vault_parent(
    files: &FileStore,
    target_path: &RelativeVaultPath,
) -> Result<RelativeVaultPath, CoreError> {
    let resolved = files.canonicalize_existing_target_parent_path(target_path.as_str());
    if resolved == target_path.as_str() {
        return Ok(target_path.clone());
    }
    RelativeVaultPath::parse(&resolved)
}

/// Returns true when `other_path` resolves to a distinct, live contained `.nom` file on disk
/// that parses cleanly and still carries `entity_id`.
///
/// Returns false when `other_path` is missing, resolves to the same physical file as
/// `current_absolute` (for example a case-only rename on a case-insensitive filesystem), is
/// unreadable/unparseable, or now holds a different entity ID.
pub(super) fn has_distinct_live_duplicate_nom(
    files: &FileStore,
    other_path: &RelativeNomPath,
    current_absolute: &Path,
    entity_id: &str,
) -> bool {
    let Ok((other_canonical, same_physical)) =
        files.resolve_contained_nom_file_with_identity(other_path, current_absolute)
    else {
        return false;
    };
    if same_physical {
        return false;
    }
    let Ok(other_raw) = FileStore::read_bounded_nom_at(&other_canonical) else {
        return false;
    };
    parse_nom_base_str(&other_raw).is_ok_and(|other_file| other_file.entity.id == entity_id)
}

/// Re-resolves `effective_relative` on disk when it differs from `requested_relative`, returning
/// the canonical physical path only when it still matches `original_absolute`.
///
/// # Errors
///
/// Returns [`CoreError::InvalidRelativeVaultPath`] if `effective_relative` is invalid.
pub(super) fn resolve_effective_physical_path(
    files: &FileStore,
    requested_relative: &str,
    effective_relative: &str,
    original_absolute: PathBuf,
) -> Result<PathBuf, CoreError> {
    if effective_relative == requested_relative {
        return Ok(original_absolute);
    }
    let effective_vault_path = RelativeVaultPath::parse(effective_relative)?;
    match files.resolve_contained_file_with_identity(&effective_vault_path, &original_absolute) {
        Ok((candidate, true)) => Ok(candidate),
        _ => Ok(original_absolute),
    }
}

/// Derives the canonical vault-relative path and any indexed `<entity_id>` matching the live
/// physical `.nom` file at `canonical_absolute`, preventing case-mismatched paths on
/// case-insensitive filesystems (Windows NTFS, Android FUSE/exFAT) from bypassing `SQLite`.
///
/// # Errors
///
/// Returns [`CoreError::IndexFailure`] when `SQLite` lookup fails with a non-degraded error.
pub(super) fn resolve_live_nom_identity_path(
    files: &FileStore,
    index: &IndexService,
    validated: &RelativeVaultPath,
    canonical_absolute: &Path,
) -> Result<(String, Option<String>), CoreError> {
    let canonical_relative = files
        .canonical_relative_path(canonical_absolute)
        .unwrap_or_else(|| validated.as_str().to_owned());
    match index.find_entity_id_by_path(&canonical_relative) {
        Ok(Some(entity_id)) => return Ok((canonical_relative, Some(entity_id))),
        Err(CoreError::IndexDegraded) => return Ok((canonical_relative, None)),
        Err(error) => return Err(error),
        Ok(None) => {}
    }

    // Query case-insensitive SQLite path candidates and confirm physical file identity (`(dev, ino)`
    // on Unix, canonical path on Windows) so corrupt, oversized, or replaced-ID files still match
    // their indexed row without conflating distinct files on case-sensitive filesystems.
    match index.find_entities_by_path_case_insensitive(&canonical_relative) {
        Ok(candidates) => {
            for (indexed_id, indexed_path) in candidates {
                if indexed_path.as_str() == canonical_relative {
                    continue;
                }
                if matches!(
                    files.resolve_contained_nom_file_with_identity(
                        &indexed_path,
                        canonical_absolute,
                    ),
                    Ok((_, true))
                ) {
                    return Ok((indexed_path.as_str().to_owned(), Some(indexed_id)));
                }
            }
        }
        Err(CoreError::IndexDegraded) => return Ok((canonical_relative, None)),
        Err(error) => return Err(error),
    }

    // Fallback for rare OS/Unicode case-folding divergences: inspect the on-disk `.nom` entity ID
    // and confirm physical file identity before reusing the indexed path.
    if let Ok(raw_nom) = FileStore::read_bounded_nom_at(canonical_absolute) {
        if let Ok(parsed) = parse_nom_base_str(&raw_nom) {
            match index.find_relative_path(&parsed.entity.id) {
                Ok(Some(indexed_path)) if indexed_path.as_str() != canonical_relative => {
                    if matches!(
                        files.resolve_contained_nom_file_with_identity(
                            &indexed_path,
                            canonical_absolute,
                        ),
                        Ok((_, true))
                    ) {
                        return Ok((indexed_path.as_str().to_owned(), Some(parsed.entity.id)));
                    }
                }
                Ok(_) | Err(CoreError::IndexDegraded) => {}
                Err(error) => return Err(error),
            }
        }
    }

    Ok((canonical_relative, None))
}

/// Returns true when `existing_path` resolves to a live contained `.nom` file on disk carrying
/// `entity_id` that is distinct from `current_relative` (when `current_relative` exists on disk).
pub(crate) fn has_live_duplicate_nom_on_disk(
    files: &FileStore,
    existing_path: &RelativeNomPath,
    current_relative: Option<&RelativeNomPath>,
    entity_id: &str,
) -> bool {
    if let Some(current_path) = current_relative {
        if let Ok(current_absolute) = files.resolve_contained_nom_file(current_path) {
            return has_distinct_live_duplicate_nom(
                files,
                existing_path,
                &current_absolute,
                entity_id,
            );
        }
    }
    let Ok(existing_canonical) = files.resolve_contained_nom_file(existing_path) else {
        return false;
    };
    let Ok(existing_raw) = FileStore::read_bounded_nom_at(&existing_canonical) else {
        return false;
    };
    parse_nom_base_str(&existing_raw)
        .is_ok_and(|existing_file| existing_file.entity.id == entity_id)
}

/// Validates raw `.nom` text against Layer 1 `NOM Base 1.0.0` and vault-wide entity ID uniqueness,
/// confirming any indexed collision against live on-disk contained files so stale or case-aliased
/// `SQLite` rows do not trigger false `DuplicateEntityId` errors.
///
/// # Errors
///
/// Returns [`CoreError::IndexFailure`] if looking up existing indexed paths fails.
pub(crate) fn validate_layer1_for_path(
    files: &FileStore,
    index: &IndexService,
    relative_path: Option<&RelativeNomPath>,
    raw_source: &str,
) -> Result<Result<FileNode, NomDiagnostic>, CoreError> {
    let file = match parse_nom_base_str(raw_source) {
        Ok(parsed) => parsed,
        Err(nom_error) => return Ok(Err(build_nom_base_diagnostic(raw_source, &nom_error))),
    };

    match index.find_relative_path(&file.entity.id) {
        Ok(Some(existing_path)) => {
            let same_file = relative_path.is_some_and(|current| current == &existing_path);
            if !same_file
                && has_live_duplicate_nom_on_disk(
                    files,
                    &existing_path,
                    relative_path,
                    &file.entity.id,
                )
            {
                let id_span =
                    find_entity_id_span(raw_source, file.entity.location().line, &file.entity.id);
                let diagnostic =
                    build_nom_diagnostic(raw_source, &CoreError::DuplicateEntityId, id_span);
                return Ok(Err(diagnostic));
            }
        }
        Ok(None) | Err(CoreError::IndexDegraded) => {}
        Err(error) => return Err(error),
    }
    Ok(Ok(file))
}

/// Logs a warning when best-effort companion `.xmp` sidecar synchronization fails after commit.
pub(crate) fn log_sidecar_io_failure(sink: &mut EventLogSink<'_>, failure: &SidecarIoFailure) {
    sink.record_log_lazy(
        LogLevel::Warn,
        &LogSource::CoreSubsystem(LogSubsystem::Core),
        "file_tags.sidecar_io_failed",
        Some(failure.message.as_str()),
        |fields| {
            fields.insert("error_code".to_owned(), failure.error_code.to_owned());
            fields.insert("operation".to_owned(), failure.operation.to_owned());
            fields.insert("path".to_owned(), failure.path.clone());
        },
    );
}
