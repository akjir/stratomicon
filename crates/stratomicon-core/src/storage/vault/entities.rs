// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Entity CRUD, raw `.nom` validation/saves, file copying, and external `.nom` reconciliation on [`VaultService`].

use std::fs;

use stratomicon_library::nom_base::model::MAX_FILE_BYTES;
use stratomicon_library::nom_base::{
    parse_nom_base_str, serialize_nom_base_with_indent, EntityNode, FileNode, NOM_BASE_VERSION,
};
use stratomicon_library::{is_valid_directive_name, NomUtcTimestamp};
use stratomicon_ruleset::{validate, CompiledRegistry};

use crate::config::NomFormatOptions;
use crate::error::CoreError;
use crate::nom::{
    format_nom_base_source, reconcile_local_save, CreateEntityRequest, EntityDetail, EntitySummary,
    IndexStats, RawNomSaveResult, RawNomValidation,
};
use crate::runtime::{RelativeNomPath, RelativeVaultPath};
use crate::storage::files::{
    build_vault_file_entry, ensure_safe_create_target_with_root, ensure_safe_move_target_with_root,
    extract_file_name, resolve_contained_vault_file_with_root, OpenedVaultFile, VaultFileEntry,
};
use crate::storage::index::{EntityFilter, FileStatSignature};

use super::helpers::{
    collect_ruleset_authoring_errors, enforce_structured_ruleset_validation, read_bounded_nom_file,
    write_file_atomically, ExternalNomReconcile,
};
use super::service::VaultService;

impl VaultService {
    /// Copies a `.nom` file inside the vault, assigning a fresh unique Base62 entity ID when Layer-1 valid.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when either path is invalid, target exists, source is missing, or persistence fails.
    pub fn copy_nom_file(
        &mut self,
        source: &RelativeVaultPath,
        target: &RelativeVaultPath,
        registry: &CompiledRegistry,
        indent_width: usize,
    ) -> Result<(VaultFileEntry, Option<(String, String)>), CoreError> {
        let source_nom = RelativeNomPath::parse(source.as_str())?;
        let target_nom = RelativeNomPath::parse(target.as_str())?;
        if source_nom == target_nom {
            return Err(CoreError::TargetPathExists);
        }
        let source_absolute = resolve_contained_vault_file_with_root(
            &self.canonical_root,
            &self.root_directory,
            source,
        )?;
        let target_absolute = ensure_safe_create_target_with_root(
            &self.canonical_root,
            &self.root_directory,
            target.as_str(),
        )?;
        let raw_source = read_bounded_nom_file(&source_absolute)?;

        if let Ok(mut parsed) = parse_nom_base_str(&raw_source) {
            let new_id = self.allocate_unique_entity_id()?;
            parsed.entity.id.clone_from(&new_id);
            parsed.entity.modified = NomUtcTimestamp::now();
            let directive = parsed.entity.directive.clone();
            let formatted = serialize_nom_base_with_indent(&parsed, indent_width)?;
            write_file_atomically(&target_absolute, &formatted)?;
            let stat = FileStatSignature::from_path(&target_absolute);
            self.index
                .upsert_entity(&target_nom, &parsed, registry, stat)?;
            let entry = build_vault_file_entry(
                &target_absolute,
                target.as_str(),
                Some(new_id.clone()),
                Some(directive.clone()),
            )?;
            return Ok((entry, Some((new_id, directive))));
        }

        write_file_atomically(&target_absolute, &raw_source)?;
        let entry = build_vault_file_entry(&target_absolute, target.as_str(), None, None)?;
        Ok((entry, None))
    }

    /// Creates a new Layer-1-valid `.nom` entity on disk, enforcing active Layer 2 `Error` diagnostics
    /// when its entity directive matches an active rule, and indexes it in `SQLite`.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when directive/path validation, Layer 1/Layer 2 validation, disk write,
    /// or indexing fails.
    pub fn create_entity(
        &mut self,
        request: &CreateEntityRequest,
        registry: &CompiledRegistry,
        indent_width: usize,
        retention_days: i64,
    ) -> Result<EntityDetail, CoreError> {
        if !is_valid_directive_name(&request.directive) || request.directive == "deleted" {
            return Err(CoreError::InvalidIdentifier);
        }
        let relative_path = self.resolve_create_path(request)?;
        let absolute_path = ensure_safe_create_target_with_root(
            &self.canonical_root,
            &self.root_directory,
            relative_path.as_str(),
        )?;

        let entity_id = self.allocate_unique_entity_id()?;
        let now = NomUtcTimestamp::now();
        let candidate = FileNode {
            deleted: Vec::new(),
            entity: EntityNode {
                blocks: request.blocks.clone(),
                directive: request.directive.clone(),
                fields: request.fields.clone(),
                id: entity_id,
                modified: now,
                span: None,
            },
            nom_version: NOM_BASE_VERSION.to_owned(),
        };
        let reconciled = reconcile_local_save(None, candidate, now, retention_days)?;
        let output_source = serialize_nom_base_with_indent(&reconciled, indent_width)?;
        let validation = enforce_structured_ruleset_validation(&reconciled, registry)?;
        write_file_atomically(&absolute_path, &output_source)?;
        let stat = FileStatSignature::from_path(&absolute_path);
        self.index
            .upsert_entity(&relative_path, &reconciled, registry, stat)?;
        self.assemble_entity_detail_with_validation(
            &relative_path,
            output_source,
            reconciled,
            validation,
        )
    }

    /// Deletes a `.nom` entity from disk and removes it from the `SQLite` index, returning its
    /// deleted relative path and refreshed index statistics.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when the entity does not exist, points to a symlink, or deletion fails.
    pub fn delete_entity(&mut self, entity_id: &str) -> Result<(String, IndexStats), CoreError> {
        let relative_path = self.require_relative_path(entity_id)?;
        match self.resolve_contained_nom_file(&relative_path) {
            Ok(absolute_path) => fs::remove_file(&absolute_path)?,
            Err(CoreError::FileNotFound) => {}
            Err(error) => return Err(error),
        }
        self.index.delete_entity(entity_id)?;
        let stats = self.index.get_stats()?;
        Ok((relative_path.as_str().to_owned(), stats))
    }

    /// Loads one entity from disk together with live backlinks, outgoing links, Layer 2 validation,
    /// and isolated ruleset authoring diagnostics (when `entity.directive == "ruleset"`).
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when the entity cannot be found, read, parsed, or queried.
    pub fn get_entity(
        &self,
        entity_id: &str,
        registry: &CompiledRegistry,
    ) -> Result<EntityDetail, CoreError> {
        let relative_path = self.require_relative_path(entity_id)?;
        let absolute_path = self.resolve_contained_nom_file(&relative_path)?;
        let raw_nom = read_bounded_nom_file(&absolute_path)?;
        let file = parse_nom_base_str(&raw_nom)?;
        self.assemble_entity_detail(&relative_path, raw_nom, file, registry)
    }

    /// Lists or searches entities via the universal `SQLite` index.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] if the `SQLite` query fails.
    pub fn list_entities(&self, filter: &EntityFilter) -> Result<Vec<EntitySummary>, CoreError> {
        self.index.list_entities(filter)
    }

    /// Moves or renames a `.nom` file on disk while preserving its stable Base62 entity ID and links,
    /// returning `(old_relative_path, detail)` with an in-place `SQLite` path update.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when the entity does not exist, target path is unsafe or exists, or move fails.
    pub fn move_entity(
        &mut self,
        entity_id: &str,
        new_relative_path: &str,
        registry: &CompiledRegistry,
    ) -> Result<(String, EntityDetail), CoreError> {
        let current_relative = self.require_relative_path(entity_id)?;
        let old_relative = current_relative.as_str().to_owned();
        let target_relative = RelativeNomPath::parse(new_relative_path)?;
        if current_relative == target_relative {
            let detail = self.get_entity(entity_id, registry)?;
            return Ok((old_relative, detail));
        }

        let canonical_source = self.resolve_contained_nom_file(&current_relative)?;
        let target_absolute = ensure_safe_move_target_with_root(
            &self.canonical_root,
            &self.root_directory,
            &canonical_source,
            current_relative.as_str(),
            target_relative.as_str(),
        )?;

        let raw_nom = read_bounded_nom_file(&canonical_source)?;
        let file = parse_nom_base_str(&raw_nom)?;
        let source_absolute = self.absolute_path_for(&current_relative);
        fs::rename(&source_absolute, &target_absolute)?;
        let stat = FileStatSignature::from_path(&target_absolute);
        self.index
            .update_entity_path(entity_id, &target_relative, stat)?;
        let detail = self.assemble_entity_detail(&target_relative, raw_nom, file, registry)?;
        Ok((old_relative, detail))
    }

    /// Reconciles an edited [`FileNode`] through `NOM Sync 1.0.0`, validates Layer 1 + active Layer 2
    /// ruleset constraints once, writes atomically, and updates `SQLite`.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when the entity does not exist, violates identity immutability, fails
    /// Layer 1 or matched Layer 2 `Error` validation, or cannot be saved.
    pub fn save_entity(
        &mut self,
        file: &FileNode,
        registry: &CompiledRegistry,
        indent_width: usize,
        retention_days: i64,
    ) -> Result<EntityDetail, CoreError> {
        let relative_path = self.require_relative_path(&file.entity.id)?;
        let absolute_path = self.resolve_contained_nom_file(&relative_path)?;
        let existing_raw = read_bounded_nom_file(&absolute_path)?;
        let existing_file = parse_nom_base_str(&existing_raw)?;

        let reconciled = reconcile_local_save(
            Some(&existing_file),
            file.clone(),
            NomUtcTimestamp::now(),
            retention_days,
        )?;
        let output_source = serialize_nom_base_with_indent(&reconciled, indent_width)?;
        let validation = enforce_structured_ruleset_validation(&reconciled, registry)?;
        write_file_atomically(&absolute_path, &output_source)?;
        let stat = FileStatSignature::from_path(&absolute_path);
        self.index
            .upsert_entity(&relative_path, &reconciled, registry, stat)?;
        self.assemble_entity_detail_with_validation(
            &relative_path,
            output_source,
            reconciled,
            validation,
        )
    }

    /// Parses raw `NOM 1.0.0` text, enforces Layer 1 syntax + ID preservation (non-blocking on Layer 2),
    /// formats with `indent_width`, writes atomically, and updates `SQLite`.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] on Layer 1 syntax errors, mismatched IDs, disk failures, or index failures.
    pub fn save_raw_nom(
        &mut self,
        entity_id: &str,
        raw_source: &str,
        registry: &CompiledRegistry,
        indent_width: usize,
    ) -> Result<EntityDetail, CoreError> {
        if raw_source.len() > MAX_FILE_BYTES {
            return Err(CoreError::NomFileTooLarge {
                length: raw_source.len(),
                max_length: MAX_FILE_BYTES,
            });
        }
        let parsed = parse_nom_base_str(raw_source)?;
        if parsed.entity.id != entity_id {
            return Err(CoreError::EntityIdMismatch);
        }
        let relative_path = self.require_relative_path(entity_id)?;
        let absolute_path = self.resolve_contained_nom_file(&relative_path)?;
        let existing_raw = read_bounded_nom_file(&absolute_path)?;
        if let Ok(existing_file) = parse_nom_base_str(&existing_raw) {
            if existing_file.entity.directive != parsed.entity.directive {
                return Err(CoreError::EntityDirectiveMismatch);
            }
        }
        let output_source = format_nom_base_source(raw_source, indent_width)?;
        let final_file = if output_source == raw_source {
            parsed
        } else {
            parse_nom_base_str(&output_source)?
        };
        write_file_atomically(&absolute_path, &output_source)?;
        let stat = FileStatSignature::from_path(&absolute_path);
        self.index
            .upsert_entity(&relative_path, &final_file, registry, stat)?;
        self.assemble_entity_detail(&relative_path, output_source, final_file, registry)
    }

    /// Persists raw `.nom` source text directly to an existing vault `.nom` file even when Layer 1
    /// syntax fails (non-blocking on Layer 2).
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when the path is unsafe, missing, symlinked, exceeds size bounds,
    /// or disk/index persistence fails.
    pub fn save_raw_nom_file(
        &mut self,
        relative_path: &str,
        raw_source: &str,
        format_options: NomFormatOptions,
        registry: &CompiledRegistry,
    ) -> Result<RawNomSaveResult, CoreError> {
        let validated = RelativeNomPath::parse(relative_path)?;
        let absolute_path = self.resolve_contained_nom_file(&validated)?;
        if raw_source.len() > MAX_FILE_BYTES {
            return Err(CoreError::NomFileTooLarge {
                length: raw_source.len(),
                max_length: MAX_FILE_BYTES,
            });
        }

        let previous_id_at_path = self.index.find_entity_id_by_path(validated.as_str())?;
        match self.validate_layer1_for_path(Some(&validated), raw_source)? {
            Ok(file) => {
                let output_source = if format_options.auto_format {
                    format_nom_base_source(raw_source, format_options.tab_width)?
                } else {
                    raw_source.to_owned()
                };
                let final_file = if output_source == raw_source {
                    file
                } else {
                    parse_nom_base_str(&output_source)?
                };
                write_file_atomically(&absolute_path, &output_source)?;
                if let Some(previous_id) = previous_id_at_path {
                    if previous_id != final_file.entity.id {
                        self.index.delete_entity(&previous_id)?;
                    }
                }
                let stat = FileStatSignature::from_path(&absolute_path);
                self.index
                    .upsert_entity(&validated, &final_file, registry, stat)?;
                let detail =
                    self.assemble_entity_detail(&validated, output_source, final_file, registry)?;
                Ok(RawNomSaveResult::Valid {
                    detail: Box::new(detail),
                })
            }
            Err(diagnostic) => {
                write_file_atomically(&absolute_path, raw_source)?;
                if let Some(previous_id) = previous_id_at_path {
                    self.index.delete_entity(&previous_id)?;
                }
                let stats = self.index.get_stats()?;
                Ok(RawNomSaveResult::Invalid {
                    diagnostic: Box::new(diagnostic),
                    raw_nom: raw_source.to_owned(),
                    relative_path: validated.as_str().to_owned(),
                    stats: Box::new(stats),
                    title: validated.title().to_owned(),
                })
            }
        }
    }

    /// Validates raw `.nom` text without modifying disk or `SQLite`, returning Layer 1 syntax/ID
    /// diagnostics, non-blocking Layer 2 validation report, and isolated `ruleset` authoring errors.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when `relative_path` is invalid or `SQLite` lookup fails.
    pub fn validate_raw_nom(
        &self,
        relative_path: Option<&str>,
        raw_source: &str,
        registry: &CompiledRegistry,
    ) -> Result<RawNomValidation, CoreError> {
        let validated_path = match relative_path {
            Some(raw_path) => Some(RelativeNomPath::parse(raw_path)?),
            None => None,
        };
        match self.validate_layer1_for_path(validated_path.as_ref(), raw_source)? {
            Ok(file) => {
                let validation = validate(&file, registry);
                let ruleset_errors = collect_ruleset_authoring_errors(&file);
                Ok(RawNomValidation {
                    diagnostic: None,
                    ruleset_errors,
                    valid: true,
                    validation: Some(validation),
                })
            }
            Err(diagnostic) => Ok(RawNomValidation {
                diagnostic: Some(diagnostic),
                ruleset_errors: Vec::new(),
                valid: false,
                validation: None,
            }),
        }
    }

    /// Opens any existing `.nom` file by relative path, returning [`OpenedVaultFile::NomEntity`]
    /// when Layer-1-valid or [`OpenedVaultFile::InvalidNom`] when Layer 1 / ID uniqueness fails.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when the path is unsafe, missing, symlinked, oversized, or unreadable.
    pub(crate) fn open_nom_file(
        &self,
        relative_path: &RelativeNomPath,
        registry: &CompiledRegistry,
    ) -> Result<OpenedVaultFile, CoreError> {
        let absolute_path = self.resolve_contained_nom_file(relative_path)?;
        let raw_nom = read_bounded_nom_file(&absolute_path)?;
        let size_bytes = u64::try_from(raw_nom.len()).unwrap_or(u64::MAX);

        match self.validate_layer1_for_path(Some(relative_path), &raw_nom)? {
            Ok(file) => {
                let detail = self.assemble_entity_detail(relative_path, raw_nom, file, registry)?;
                Ok(OpenedVaultFile::NomEntity {
                    detail: Box::new(detail),
                    relative_path: relative_path.as_str().to_owned(),
                })
            }
            Err(diagnostic) => Ok(OpenedVaultFile::InvalidNom {
                diagnostic,
                file_name: extract_file_name(relative_path.as_str()),
                raw_nom,
                relative_path: relative_path.as_str().to_owned(),
                size_bytes,
                title: relative_path.title().to_owned(),
            }),
        }
    }

    /// Reconciles an externally created, modified, moved, or deleted `.nom` file against the index
    /// without following symlinks.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when reading or updating the `SQLite` index fails.
    pub(crate) fn reconcile_external_nom_file(
        &mut self,
        relative_path: &RelativeNomPath,
        registry: &CompiledRegistry,
    ) -> Result<ExternalNomReconcile, CoreError> {
        let canonical_file = match self.resolve_contained_nom_file(relative_path) {
            Ok(path) => path,
            Err(CoreError::FileNotFound) => {
                if let Some(existing_id) =
                    self.index.find_entity_id_by_path(relative_path.as_str())?
                {
                    self.index.delete_entity(&existing_id)?;
                    return Ok(ExternalNomReconcile::Deleted {
                        entity_id: existing_id,
                        relative_path: relative_path.as_str().to_owned(),
                    });
                }
                return Ok(ExternalNomReconcile::Unchanged);
            }
            Err(_) => {
                if self
                    .index
                    .find_entity_id_by_path(relative_path.as_str())?
                    .is_some()
                {
                    return self.invalidate_indexed_path(relative_path);
                }
                return Ok(ExternalNomReconcile::Unchanged);
            }
        };

        let Ok(raw_nom) = read_bounded_nom_file(&canonical_file) else {
            return self.invalidate_indexed_path(relative_path);
        };
        let Ok(file) = parse_nom_base_str(&raw_nom) else {
            return self.invalidate_indexed_path(relative_path);
        };
        let entity_id = file.entity.id.clone();
        let entity_directive = file.entity.directive.clone();
        let previous_path = self.index.find_relative_path(&entity_id)?;

        if let Some(ref old_path) = previous_path {
            if old_path != relative_path && self.resolve_contained_nom_file(old_path).is_ok() {
                return self.invalidate_indexed_path(relative_path);
            }
        }
        if let Some(previous_id_at_path) =
            self.index.find_entity_id_by_path(relative_path.as_str())?
        {
            if previous_id_at_path != entity_id {
                self.index.delete_entity(&previous_id_at_path)?;
            }
        }

        let stat = FileStatSignature::from_path(&canonical_file);
        self.index
            .upsert_entity(relative_path, &file, registry, stat)?;
        Ok(match previous_path {
            None => ExternalNomReconcile::Created {
                entity_directive,
                entity_id,
                relative_path: relative_path.as_str().to_owned(),
            },
            Some(old_path) if old_path.as_str() != relative_path.as_str() => {
                ExternalNomReconcile::Moved {
                    entity_id,
                    new_relative_path: relative_path.as_str().to_owned(),
                    old_relative_path: old_path.as_str().to_owned(),
                }
            }
            Some(_) => ExternalNomReconcile::Updated {
                entity_id,
                relative_path: relative_path.as_str().to_owned(),
            },
        })
    }
}
