// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Entity-blind local vault filesystem coordinator unifying canonical `NOM Base 1.0.0` `.nom` files,
//! Core plugin starter seeds, active `STRAT-RULESET 0.5.0` validation, and the `SQLite` index.

use std::fs;
use std::io::ErrorKind;
use std::path::{Path, PathBuf};

use stratomicon_library::nom_base::model::MAX_FILE_BYTES;
use stratomicon_library::nom_base::{
    parse_nom_base_str, serialize_nom_base, EntityNode, FileNode, NOM_BASE_VERSION,
};
use stratomicon_library::{
    compose_renamed_folder_relative_path, generate_unique_entity_id, is_valid_directive_name,
    is_valid_entity_id, is_valid_folder_name, rewrite_relative_path_prefix, NomUtcTimestamp,
};
use stratomicon_plugin::ActiveCoreVaultSeed;

use crate::config_types::NomFormatOptions;
use crate::error::CoreError;
use crate::files::{
    build_vault_file_entry, delete_contained_vault_folder, discover_vault_files,
    ensure_safe_create_target, ensure_safe_move_target, extract_file_name,
    prepare_contained_folder_move, prepare_contained_folder_rename, rename_directory_on_disk,
    resolve_contained_vault_file, DeletedFolder, OpenedVaultFile, RenamedFolder, VaultFileEntry,
};
use crate::fs_util::write_utf8_atomically;
use crate::index::{EntityFilter, VaultIndex, INDEX_FILE_NAME};
use crate::model::{
    format_blocking_validation_detail, CreateEntityRequest, EntityDetail, EntitySummary,
    IndexStats, RawNomSaveResult, RawNomValidation,
};
use crate::nom_diagnostic::{
    build_nom_base_diagnostic, build_nom_diagnostic, find_entity_id_span, NomDiagnostic,
};
use crate::nom_sync::{format_nom_base_source, reconcile_local_save};
use crate::ruleset::{
    check_ruleset, validate, CompileError, CompiledRegistry, EntityValidationStatus,
};
use crate::runtime::{
    RelativeFolderPath, RelativeNomPath, RelativeVaultPath, VaultPath,
    EXTERNAL_PLUGINS_SUBDIRECTORY, INTERNAL_METADATA_DIRECTORY, NOM_EXTENSION,
};

/// Fallback filename stem used when creating an entity with an empty or unsanitizable title.
const DEFAULT_UNTITLED_STEM: &str = "Untitled";

/// Maximum UTF-8 byte length for a filename stem derived from a requested entity title.
const MAX_DERIVED_FILENAME_STEM_BYTES: usize = 200;

/// Maximum number of non-hidden directories scanned inside a single vault.
const MAX_VAULT_FOLDERS: usize = 5_000;

/// Outcome produced when reconciling an external `.nom` file change against the `SQLite` index.
#[derive(Clone, Debug, Eq, PartialEq)]
pub(crate) enum ExternalNomReconcile {
    /// A new `.nom` file was parsed and inserted into the index.
    Created {
        /// Root `<entity_directive>` name of the discovered entity.
        entity_directive: String,
        /// Stable 10-character Base62 entity identifier.
        entity_id: String,
        /// Normalized relative `.nom` file path.
        relative_path: String,
    },
    /// A previously indexed `.nom` file was removed from disk and deleted from the index.
    Deleted {
        /// Stable identifier of the removed entity.
        entity_id: String,
        /// Normalized relative `.nom` file path.
        relative_path: String,
    },
    /// A `.nom` file on disk failed Layer 1 parsing or collided on entity ID and was removed from the index.
    Invalidated {
        /// Normalized relative `.nom` file path.
        relative_path: String,
    },
    /// An existing entity identifier appeared at a different `.nom` path.
    Moved {
        /// Stable entity identifier.
        entity_id: String,
        /// Normalized relative `.nom` path after relocation.
        new_relative_path: String,
        /// Normalized relative `.nom` path before relocation.
        old_relative_path: String,
    },
    /// File was absent on disk and not present in the index.
    Unchanged,
    /// An existing `.nom` file changed on disk and was re-indexed in place.
    Updated {
        /// Stable entity identifier.
        entity_id: String,
        /// Normalized relative `.nom` file path.
        relative_path: String,
    },
}

/// High-level vault snapshot returned after opening or switching a vault.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct VaultSnapshot {
    /// Indexed summaries for all Layer-1-valid `.nom` entities in the vault.
    pub entities: Vec<EntitySummary>,
    /// Sorted list of all non-hidden regular files in the vault (`.nom` and non-`.nom`).
    pub files: Vec<VaultFileEntry>,
    /// Sorted normalized relative paths of all non-hidden folders in the vault.
    pub folders: Vec<String>,
    /// Aggregate `SQLite` index statistics.
    pub stats: IndexStats,
    /// Normalized local vault directory path.
    pub vault_path: String,
}

/// Coordinates canonical `.nom` file operations on disk with the disposable `SQLite` index.
pub struct VaultService {
    index: VaultIndex,
    root_directory: PathBuf,
    vault_path: VaultPath,
}

impl VaultService {
    /// Opens a local vault directory, optionally seeding validated Core plugin `.nom` seeds when empty,
    /// and builds the disposable `SQLite` index using `registry` for `FieldRef` link extraction.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when the path is invalid or vault initialization fails.
    pub fn open(
        raw_vault_path: &str,
        core_seeds: &[ActiveCoreVaultSeed],
        registry: &CompiledRegistry,
    ) -> Result<Self, CoreError> {
        let vault_path = VaultPath::parse(raw_vault_path)?;
        let root_directory = PathBuf::from(vault_path.as_str());
        ensure_vault_directories(&root_directory)?;

        if !core_seeds.is_empty() && !directory_has_nom_files(&root_directory)? {
            seed_vault_from_core_plugins(&root_directory, core_seeds)?;
        }

        let database_path = root_directory
            .join(INTERNAL_METADATA_DIRECTORY)
            .join(INDEX_FILE_NAME);
        let mut index = VaultIndex::open(database_path)?;
        index.rebuild_from_vault_directory(&root_directory, registry)?;

        Ok(Self {
            index,
            root_directory,
            vault_path,
        })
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
        let absolute_path = self.absolute_path_for(&relative_path);
        if absolute_path.exists() {
            return Err(CoreError::TargetPathExists);
        }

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
        let canonical = serialize_nom_base(&reconciled)?;
        enforce_structured_ruleset_validation(&reconciled, registry)?;
        let output_source = format_nom_base_source(&canonical, indent_width)?;
        write_file_atomically(&absolute_path, &output_source)?;
        self.index
            .upsert_entity(&relative_path, &reconciled, registry)?;
        self.get_entity(&reconciled.entity.id, registry)
    }

    /// Creates a new directory inside the open vault and returns the refreshed folder list.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when the folder path is unsafe, already exists, or creation fails.
    pub fn create_folder(&mut self, raw_relative_path: &str) -> Result<Vec<String>, CoreError> {
        let folder_path = RelativeFolderPath::parse(raw_relative_path)?;
        let absolute_path = self.root_directory.join(folder_path.as_str());
        if absolute_path.exists() {
            return Err(CoreError::TargetPathExists);
        }
        fs::create_dir_all(&absolute_path)?;
        self.list_folders()
    }

    /// Deletes a `.nom` entity from disk and removes it from the `SQLite` index.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when the entity does not exist or deletion fails.
    pub fn delete_entity(&mut self, entity_id: &str) -> Result<IndexStats, CoreError> {
        let relative_path = self.require_relative_path(entity_id)?;
        let absolute_path = self.absolute_path_for(&relative_path);
        if absolute_path.exists() {
            fs::remove_file(&absolute_path)?;
        }
        self.index.delete_entity(entity_id)?;
        self.index.get_stats()
    }

    /// Finds the indexed entity identifier for a normalized relative `.nom` path.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when the index query fails.
    pub(crate) fn find_entity_id_by_path(
        &self,
        relative_path: &str,
    ) -> Result<Option<String>, CoreError> {
        self.index.find_entity_id_by_path(relative_path)
    }

    /// Finds the normalized relative `.nom` path currently indexed for `entity_id`.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when the index query fails.
    pub(crate) fn find_relative_path(&self, entity_id: &str) -> Result<Option<String>, CoreError> {
        Ok(self
            .index
            .find_relative_path(entity_id)?
            .map(|path| path.as_str().to_owned()))
    }

    /// Returns aggregate entity, block, and link counts from the disposable `SQLite` index.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when the index query fails.
    pub(crate) fn get_index_stats(&self) -> Result<IndexStats, CoreError> {
        self.index.get_stats()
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
        let absolute_path = self.absolute_path_for(&relative_path);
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

    /// Lists all non-hidden relative folder paths currently present in the vault.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when directory traversal or path validation fails.
    pub fn list_folders(&self) -> Result<Vec<String>, CoreError> {
        discover_vault_folders(&self.root_directory)
    }

    /// Lists all non-hidden regular files in the vault (including non-`.nom` files).
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when directory scanning or index lookup fails.
    pub fn list_vault_files(&self) -> Result<Vec<VaultFileEntry>, CoreError> {
        let entities = self.index.list_entities(&EntityFilter::default())?;
        discover_vault_files(&self.root_directory, &entities)
    }

    /// Moves or renames a `.nom` file on disk while preserving its stable Base62 entity ID and links.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when the entity does not exist, target path is unsafe or exists, or move fails.
    pub fn move_entity(
        &mut self,
        entity_id: &str,
        new_relative_path: &str,
        registry: &CompiledRegistry,
    ) -> Result<EntityDetail, CoreError> {
        let current_relative = self.require_relative_path(entity_id)?;
        let target_relative = RelativeNomPath::parse(new_relative_path)?;
        if current_relative == target_relative {
            return self.get_entity(entity_id, registry);
        }

        let source_absolute = self.absolute_path_for(&current_relative);
        let source_meta = fs::symlink_metadata(&source_absolute)?;
        if source_meta.file_type().is_symlink() || !source_meta.is_file() {
            return Err(CoreError::InvalidRelativeNomPath);
        }
        let canonical_source = fs::canonicalize(&source_absolute)?;
        let target_absolute = ensure_safe_move_target(
            &self.root_directory,
            &canonical_source,
            current_relative.as_str(),
            target_relative.as_str(),
        )?;

        let raw_nom = read_bounded_nom_file(&source_absolute)?;
        let file = parse_nom_base_str(&raw_nom)?;
        fs::rename(&source_absolute, &target_absolute)?;
        self.index
            .upsert_entity(&target_relative, &file, registry)?;
        self.get_entity(entity_id, registry)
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
        let vault_path = RelativeVaultPath::parse(relative_path.as_str())?;
        let absolute_path = resolve_contained_vault_file(&self.root_directory, &vault_path)?;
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

    /// Reconciles an externally created, modified, moved, or deleted `.nom` file against the index.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when reading or updating the `SQLite` index fails.
    pub(crate) fn reconcile_external_nom_file(
        &mut self,
        relative_path: &RelativeNomPath,
        registry: &CompiledRegistry,
    ) -> Result<ExternalNomReconcile, CoreError> {
        let absolute_path = self.absolute_path_for(relative_path);
        if absolute_path.is_file() {
            let Ok(raw_nom) = read_bounded_nom_file(&absolute_path) else {
                return self.invalidate_indexed_path(relative_path);
            };
            let Ok(file) = self.validate_layer1_for_path(Some(relative_path), &raw_nom)? else {
                return self.invalidate_indexed_path(relative_path);
            };
            let entity_id = file.entity.id.clone();
            let entity_directive = file.entity.directive.clone();
            let previous_path = self.index.find_relative_path(&entity_id)?;
            if let Some(previous_id_at_path) =
                self.index.find_entity_id_by_path(relative_path.as_str())?
            {
                if previous_id_at_path != entity_id {
                    self.index.delete_entity(&previous_id_at_path)?;
                }
            }
            self.index.upsert_entity(relative_path, &file, registry)?;
            return Ok(match previous_path {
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
            });
        }

        if let Some(existing_id) = self.index.find_entity_id_by_path(relative_path.as_str())? {
            self.index.delete_entity(&existing_id)?;
            return Ok(ExternalNomReconcile::Deleted {
                entity_id: existing_id,
                relative_path: relative_path.as_str().to_owned(),
            });
        }
        Ok(ExternalNomReconcile::Unchanged)
    }

    /// Deletes the `SQLite` database file and rebuilds it completely from canonical `.nom` files.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] if removing or rebuilding the index fails.
    pub fn rebuild_index(&mut self, registry: &CompiledRegistry) -> Result<IndexStats, CoreError> {
        let database_path = self.index.database_path().to_path_buf();
        let placeholder_path = self
            .root_directory
            .join(INTERNAL_METADATA_DIRECTORY)
            .join("rebuild-staging.sqlite3");

        let staging_index = VaultIndex::open(placeholder_path.clone())?;
        let previous_index = std::mem::replace(&mut self.index, staging_index);
        drop(previous_index);

        remove_file_if_exists(&database_path)?;
        let mut rebuilt_index = VaultIndex::open(database_path)?;
        let stats = rebuilt_index.rebuild_from_vault_directory(&self.root_directory, registry)?;
        let old_staging = std::mem::replace(&mut self.index, rebuilt_index);
        drop(old_staging);
        remove_file_if_exists(&placeholder_path)?;
        Ok(stats)
    }

    /// Re-indexes all vault `.nom` files in place when active plugin rulesets change (updating `FieldRef` links).
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] if scanning or updating the `SQLite` index fails.
    pub(crate) fn refresh_index_for_ruleset_change(
        &mut self,
        registry: &CompiledRegistry,
    ) -> Result<IndexStats, CoreError> {
        self.index
            .rebuild_from_vault_directory(&self.root_directory, registry)
    }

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
        let source_absolute = resolve_contained_vault_file(&self.root_directory, source)?;
        let target_absolute = ensure_safe_create_target(&self.root_directory, target.as_str())?;
        let raw_source = read_bounded_nom_file(&source_absolute)?;

        if let Ok(mut parsed) = parse_nom_base_str(&raw_source) {
            let new_id = self.allocate_unique_entity_id()?;
            parsed.entity.id.clone_from(&new_id);
            parsed.entity.modified = NomUtcTimestamp::now();
            let directive = parsed.entity.directive.clone();
            let canonical = serialize_nom_base(&parsed)?;
            let formatted = format_nom_base_source(&canonical, indent_width)?;
            write_file_atomically(&target_absolute, &formatted)?;
            self.index.upsert_entity(&target_nom, &parsed, registry)?;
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

    /// Deletes a contained vault folder (requiring empty when `!recursive`) and removes any indexed
    /// descendant `.nom` entities from `SQLite`.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when the folder is invalid, missing, non-empty (if `!recursive`), or fails I/O.
    pub fn delete_folder(
        &mut self,
        relative_path: &str,
        recursive: bool,
    ) -> Result<DeletedFolder, CoreError> {
        let folder = RelativeFolderPath::parse(relative_path)?;
        delete_contained_vault_folder(&self.root_directory, &folder, recursive)?;
        let deleted_entity_count = self.index.delete_entities_in_folder(folder.as_str())?;
        Ok(DeletedFolder {
            deleted_entity_count,
            folders: self.list_folders()?,
            relative_path: folder.as_str().to_owned(),
        })
    }

    /// Moves a vault folder to a new relative vault path, updating all indexed descendant `.nom` paths
    /// atomically while preserving stable entity identifiers and interlinks.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when either path is invalid, moving into self, source is missing, target
    /// collides, or disk/index updates fail.
    pub fn move_folder(
        &mut self,
        old_relative_path: &str,
        new_relative_path: &str,
    ) -> Result<RenamedFolder, CoreError> {
        let source_folder = RelativeFolderPath::parse(old_relative_path)?;
        let target_folder = RelativeFolderPath::parse(new_relative_path)?;
        let resolved =
            prepare_contained_folder_move(&self.root_directory, &source_folder, &target_folder)?;

        if source_folder == target_folder {
            return Ok(RenamedFolder {
                folders: self.list_folders()?,
                moved_entity_count: 0,
                new_relative_path: target_folder.as_str().to_owned(),
                old_relative_path: source_folder.as_str().to_owned(),
            });
        }

        let current_folders = self.list_folders()?;
        validate_descendant_folder_paths(
            &current_folders,
            source_folder.as_str(),
            target_folder.as_str(),
        )?;
        let planned_updates = self
            .index
            .plan_folder_prefix_rename(source_folder.as_str(), target_folder.as_str())?;

        rename_directory_on_disk(
            &resolved.source_absolute,
            &resolved.target_absolute,
            resolved.is_case_only_same_dir,
        )?;
        if let Err(index_error) = self.index.apply_folder_prefix_rename(&planned_updates) {
            let _ = rename_directory_on_disk(
                &resolved.target_absolute,
                &resolved.source_absolute,
                resolved.is_case_only_same_dir,
            );
            return Err(index_error);
        }

        Ok(RenamedFolder {
            folders: self.list_folders()?,
            moved_entity_count: planned_updates.len(),
            new_relative_path: target_folder.as_str().to_owned(),
            old_relative_path: source_folder.as_str().to_owned(),
        })
    }

    /// Renames a folder in place inside the open vault, updating all indexed descendant `.nom` paths
    /// atomically while preserving every stable entity identifier and interlink.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when the source path is invalid, symlinked, or missing, `new_name` is
    /// invalid, a folder or file with the target name already exists, or persistence fails.
    pub fn rename_folder(
        &mut self,
        old_relative_path: &str,
        new_name: &str,
    ) -> Result<RenamedFolder, CoreError> {
        let source_folder = RelativeFolderPath::parse(old_relative_path)?;
        let trimmed_name = new_name.trim();
        if !is_valid_folder_name(trimmed_name) {
            return Err(CoreError::InvalidFolderName);
        }
        let target_raw = compose_renamed_folder_relative_path(source_folder.as_str(), trimmed_name)
            .ok_or(CoreError::InvalidFolderName)?;
        let target_folder =
            RelativeFolderPath::parse(&target_raw).map_err(|_| CoreError::InvalidFolderName)?;
        let resolved =
            prepare_contained_folder_rename(&self.root_directory, &source_folder, &target_folder)?;

        if source_folder == target_folder {
            return Ok(RenamedFolder {
                folders: self.list_folders()?,
                moved_entity_count: 0,
                new_relative_path: target_folder.as_str().to_owned(),
                old_relative_path: source_folder.as_str().to_owned(),
            });
        }

        let current_folders = self.list_folders()?;
        validate_descendant_folder_paths(
            &current_folders,
            source_folder.as_str(),
            target_folder.as_str(),
        )?;
        let planned_updates = self
            .index
            .plan_folder_prefix_rename(source_folder.as_str(), target_folder.as_str())?;

        rename_directory_on_disk(
            &resolved.source_absolute,
            &resolved.target_absolute,
            resolved.is_case_only_same_dir,
        )?;
        if let Err(index_error) = self.index.apply_folder_prefix_rename(&planned_updates) {
            let _ = rename_directory_on_disk(
                &resolved.target_absolute,
                &resolved.source_absolute,
                resolved.is_case_only_same_dir,
            );
            return Err(index_error);
        }

        Ok(RenamedFolder {
            folders: self.list_folders()?,
            moved_entity_count: planned_updates.len(),
            new_relative_path: target_folder.as_str().to_owned(),
            old_relative_path: source_folder.as_str().to_owned(),
        })
    }

    /// Reconciles an edited [`FileNode`] through `NOM Sync 1.0.0`, validates Layer 1 + active Layer 2
    /// ruleset constraints, writes atomically, and updates `SQLite`.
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
        let absolute_path = self.absolute_path_for(&relative_path);
        let existing_raw = read_bounded_nom_file(&absolute_path)?;
        let existing_file = parse_nom_base_str(&existing_raw)?;

        let reconciled = reconcile_local_save(
            Some(&existing_file),
            file.clone(),
            NomUtcTimestamp::now(),
            retention_days,
        )?;
        let canonical = serialize_nom_base(&reconciled)?;
        enforce_structured_ruleset_validation(&reconciled, registry)?;
        let output_source = format_nom_base_source(&canonical, indent_width)?;
        write_file_atomically(&absolute_path, &output_source)?;
        self.index
            .upsert_entity(&relative_path, &reconciled, registry)?;
        self.get_entity(&reconciled.entity.id, registry)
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
        let absolute_path = self.absolute_path_for(&relative_path);
        let output_source = format_nom_base_source(raw_source, indent_width)?;
        write_file_atomically(&absolute_path, &output_source)?;
        self.index
            .upsert_entity(&relative_path, &parsed, registry)?;
        self.get_entity(entity_id, registry)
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
        let vault_path = RelativeVaultPath::parse(validated.as_str())?;
        let absolute_path = resolve_contained_vault_file(&self.root_directory, &vault_path)?;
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
                write_file_atomically(&absolute_path, &output_source)?;
                if let Some(previous_id) = previous_id_at_path {
                    if previous_id != file.entity.id {
                        self.index.delete_entity(&previous_id)?;
                    }
                }
                self.index.upsert_entity(&validated, &file, registry)?;
                let detail = self.get_entity(&file.entity.id, registry)?;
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

    /// Returns a full list snapshot and index stats for the currently open vault.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] if querying the index fails.
    pub fn snapshot(&self) -> Result<VaultSnapshot, CoreError> {
        let entities = self.index.list_entities(&EntityFilter::default())?;
        let files = discover_vault_files(&self.root_directory, &entities)?;
        let folders = self.list_folders()?;
        let stats = self.index.get_stats()?;
        Ok(VaultSnapshot {
            entities,
            files,
            folders,
            stats,
            vault_path: self.vault_path.as_str().to_owned(),
        })
    }

    /// Returns the filesystem root directory of the open vault.
    #[must_use]
    pub(crate) fn root_directory(&self) -> &Path {
        self.root_directory.as_path()
    }

    /// Returns the validated vault path.
    #[must_use]
    pub const fn vault_path(&self) -> &VaultPath {
        &self.vault_path
    }

    /// Resolves a validated relative `.nom` path against the vault root.
    fn absolute_path_for(&self, relative_path: &RelativeNomPath) -> PathBuf {
        self.root_directory.join(relative_path.as_str())
    }

    /// Generates a vault-unique 10-character Base62 `<entity_id>`.
    fn allocate_unique_entity_id(&self) -> Result<String, CoreError> {
        generate_unique_entity_id(|candidate| {
            self.index
                .find_relative_path(candidate)
                .ok()
                .flatten()
                .is_some()
        })
        .ok_or(CoreError::DuplicateEntityId)
    }

    /// Builds a complete [`EntityDetail`] from an already-parsed [`FileNode`].
    fn assemble_entity_detail(
        &self,
        relative_path: &RelativeNomPath,
        raw_nom: String,
        file: FileNode,
        registry: &CompiledRegistry,
    ) -> Result<EntityDetail, CoreError> {
        let backlinks = self.index.get_backlinks(&file.entity.id)?;
        let outgoing_links = self.index.get_outgoing_links(&file.entity.id)?;
        let stats = self.index.get_stats()?;
        let validation = validate(&file, registry);
        let ruleset_errors = collect_ruleset_authoring_errors(&file);
        Ok(EntityDetail {
            backlinks,
            file,
            outgoing_links,
            raw_nom,
            relative_path: relative_path.as_str().to_owned(),
            ruleset_errors,
            stats,
            title: relative_path.title().to_owned(),
            validation,
        })
    }

    /// Removes any previously indexed entity at `relative_path` after external corruption.
    fn invalidate_indexed_path(
        &mut self,
        relative_path: &RelativeNomPath,
    ) -> Result<ExternalNomReconcile, CoreError> {
        if let Some(existing_id) = self.index.find_entity_id_by_path(relative_path.as_str())? {
            self.index.delete_entity(&existing_id)?;
        }
        Ok(ExternalNomReconcile::Invalidated {
            relative_path: relative_path.as_str().to_owned(),
        })
    }

    /// Looks up the relative path for `entity_id`, returning [`CoreError::EntityNotFound`] if absent.
    fn require_relative_path(&self, entity_id: &str) -> Result<RelativeNomPath, CoreError> {
        if !is_valid_entity_id(entity_id) {
            return Err(CoreError::InvalidIdentifier);
        }
        self.index
            .find_relative_path(entity_id)?
            .ok_or(CoreError::EntityNotFound)
    }

    /// Resolves either the user-requested relative path or `<sanitized_title>.nom` at vault root.
    fn resolve_create_path(
        &self,
        request: &CreateEntityRequest,
    ) -> Result<RelativeNomPath, CoreError> {
        if let Some(raw_relative) = &request.relative_path {
            let trimmed = raw_relative.trim();
            if !trimmed.is_empty() {
                return RelativeNomPath::parse(trimmed);
            }
        }

        let stem = derive_filename_stem_from_title(&request.title);
        let candidate = format!("{stem}{NOM_EXTENSION}");
        let parsed = RelativeNomPath::parse(&candidate)?;
        if !self.absolute_path_for(&parsed).exists() {
            return Ok(parsed);
        }
        Err(CoreError::TargetPathExists)
    }

    /// Validates raw `.nom` text against Layer 1 `NOM Base 1.0.0` and vault-wide entity ID uniqueness.
    fn validate_layer1_for_path(
        &self,
        relative_path: Option<&RelativeNomPath>,
        raw_source: &str,
    ) -> Result<Result<FileNode, NomDiagnostic>, CoreError> {
        let file = match parse_nom_base_str(raw_source) {
            Ok(parsed) => parsed,
            Err(nom_error) => return Ok(Err(build_nom_base_diagnostic(raw_source, &nom_error))),
        };

        if let Some(existing_path) = self.index.find_relative_path(&file.entity.id)? {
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
}

/// Ensures the vault root, `.stratomicon/`, and `.stratomicon/plugins/` directories exist.
///
/// # Errors
///
/// Returns [`CoreError::Io`] if directory creation fails.
pub(crate) fn ensure_vault_directories(vault_root: &Path) -> Result<(), CoreError> {
    fs::create_dir_all(vault_root)?;
    let internal_dir = vault_root.join(INTERNAL_METADATA_DIRECTORY);
    fs::create_dir_all(&internal_dir)?;
    fs::create_dir_all(internal_dir.join(EXTERNAL_PLUGINS_SUBDIRECTORY))?;
    Ok(())
}

/// Collects isolated `STRAT-RULESET 0.5.0` authoring errors when `file.entity.directive == "ruleset"`.
fn collect_ruleset_authoring_errors(file: &FileNode) -> Vec<CompileError> {
    if file.entity.directive != "ruleset" {
        return Vec::new();
    }
    check_ruleset(file, None).err().unwrap_or_default()
}

/// Derives a safe cross-platform readable `.nom` filename stem from an arbitrary title string.
fn derive_filename_stem_from_title(raw_title: &str) -> String {
    let capacity = raw_title.len().min(MAX_DERIVED_FILENAME_STEM_BYTES);
    let mut sanitized = String::with_capacity(capacity);
    let mut previous_was_space = true;

    for character in raw_title.chars() {
        let is_forbidden = character.is_control()
            || matches!(
                character,
                '/' | '\\' | ':' | '*' | '?' | '"' | '<' | '>' | '|'
            );
        if is_forbidden || character.is_whitespace() {
            if !previous_was_space && sanitized.len() < MAX_DERIVED_FILENAME_STEM_BYTES {
                sanitized.push(' ');
                previous_was_space = true;
            }
            continue;
        }
        if sanitized.len() + character.len_utf8() > MAX_DERIVED_FILENAME_STEM_BYTES {
            break;
        }
        sanitized.push(character);
        previous_was_space = false;
    }

    let cleaned = sanitized.trim().trim_start_matches(['.', ' ']).trim();
    if cleaned.is_empty() {
        DEFAULT_UNTITLED_STEM.to_owned()
    } else {
        cleaned.to_owned()
    }
}

/// Checks whether `vault_root` already contains at least one non-hidden `.nom` file.
fn directory_has_nom_files(vault_root: &Path) -> Result<bool, CoreError> {
    let mut pending = vec![vault_root.to_path_buf()];
    while let Some(directory) = pending.pop() {
        if scan_dir_for_any_nom(&directory, &mut pending)? {
            return Ok(true);
        }
    }
    Ok(false)
}

/// Discovers all non-hidden directories inside `vault_root` sorted lexicographically.
fn discover_vault_folders(vault_root: &Path) -> Result<Vec<String>, CoreError> {
    let mut pending = vec![vault_root.to_path_buf()];
    let mut discovered = Vec::new();
    while let Some(directory) = pending.pop() {
        scan_dir_for_folders(vault_root, &directory, &mut pending, &mut discovered)?;
    }
    discovered.sort();
    Ok(discovered)
}

/// Enforces Decision 4A on structured entity writes: rejects Layer 2 `Error` diagnostics when
/// `entity_status == Matched`, while permitting `UnrecognizedEntity`, `MetaRuleset`, and `Warning`s.
fn enforce_structured_ruleset_validation(
    file: &FileNode,
    registry: &CompiledRegistry,
) -> Result<(), CoreError> {
    let report = validate(file, registry);
    if matches!(report.entity_status, EntityValidationStatus::Matched { .. }) && report.has_errors()
    {
        return Err(CoreError::SchemaValidationFailed {
            detail: format_blocking_validation_detail(&report),
        });
    }
    Ok(())
}

/// Reads a bounded `.nom` file from disk enforcing [`MAX_FILE_BYTES`].
fn read_bounded_nom_file(path: &Path) -> Result<String, CoreError> {
    let metadata = fs::metadata(path)?;
    let length = usize::try_from(metadata.len()).unwrap_or(usize::MAX);
    if length > MAX_FILE_BYTES {
        return Err(CoreError::NomFileTooLarge {
            length,
            max_length: MAX_FILE_BYTES,
        });
    }
    Ok(fs::read_to_string(path)?)
}

/// Removes a file from disk if present, ignoring `NotFound`.
fn remove_file_if_exists(path: &Path) -> Result<(), CoreError> {
    match fs::remove_file(path) {
        Ok(()) => Ok(()),
        Err(error) if error.kind() == ErrorKind::NotFound => Ok(()),
        Err(error) => Err(CoreError::Io(error)),
    }
}

/// Scans one directory for any non-hidden `.nom` file, queueing subdirectories.
fn scan_dir_for_any_nom(directory: &Path, pending: &mut Vec<PathBuf>) -> Result<bool, CoreError> {
    for entry_result in fs::read_dir(directory)? {
        let entry = entry_result?;
        let file_type = entry.file_type()?;
        if file_type.is_symlink() {
            continue;
        }
        let file_name = entry.file_name();
        let Some(name_str) = file_name.to_str() else {
            continue;
        };
        if name_str.starts_with('.') {
            continue;
        }
        if file_type.is_dir() {
            pending.push(entry.path());
        } else if file_type.is_file() && name_str.ends_with(NOM_EXTENSION) {
            return Ok(true);
        }
    }
    Ok(false)
}

/// Scans one directory for non-hidden child folders, enforcing [`MAX_VAULT_FOLDERS`].
fn scan_dir_for_folders(
    vault_root: &Path,
    directory: &Path,
    pending: &mut Vec<PathBuf>,
    discovered: &mut Vec<String>,
) -> Result<(), CoreError> {
    for entry_result in fs::read_dir(directory)? {
        let entry = entry_result?;
        let file_type = entry.file_type()?;
        if file_type.is_symlink() || !file_type.is_dir() {
            continue;
        }
        let file_name = entry.file_name();
        let Some(name_str) = file_name.to_str() else {
            continue;
        };
        if name_str.starts_with('.') {
            continue;
        }
        let entry_path = entry.path();
        if let Ok(relative) = entry_path.strip_prefix(vault_root) {
            if let Some(relative_str) = relative.to_str() {
                if let Ok(validated) = RelativeFolderPath::parse(relative_str) {
                    if discovered.len() >= MAX_VAULT_FOLDERS {
                        return Err(CoreError::VaultFileLimitExceeded {
                            max_files: MAX_VAULT_FOLDERS,
                        });
                    }
                    discovered.push(validated.as_str().to_owned());
                    pending.push(entry_path);
                }
            }
        }
    }
    Ok(())
}

/// Validates and writes active Core plugin starter `.nom` seeds into an empty `vault_root`.
fn seed_vault_from_core_plugins(
    vault_root: &Path,
    seeds: &[ActiveCoreVaultSeed],
) -> Result<(), CoreError> {
    for seed in seeds {
        let validated_target = RelativeNomPath::parse(&seed.target)?;
        let parsed = parse_nom_base_str(&seed.raw_nom)?;
        let canonical = serialize_nom_base(&parsed)?;
        let target_path = vault_root.join(validated_target.as_str());
        if let Some(parent_directory) = target_path.parent() {
            fs::create_dir_all(parent_directory)?;
        }
        write_file_atomically(&target_path, &canonical)?;
    }
    Ok(())
}

/// Verifies every descendant folder path under `old_folder` remains valid after prefix rewrite.
fn validate_descendant_folder_paths(
    all_folders: &[String],
    old_folder: &str,
    new_folder: &str,
) -> Result<(), CoreError> {
    for folder in all_folders {
        if let Some(rewritten) = rewrite_relative_path_prefix(folder, old_folder, new_folder) {
            let _ = RelativeFolderPath::parse(&rewritten)?;
        }
    }
    Ok(())
}

/// Atomically writes UTF-8 `.nom` content via sibling temporary file rename.
fn write_file_atomically(target_path: &Path, content: &str) -> Result<(), CoreError> {
    write_utf8_atomically(
        target_path,
        "stratomicon-nom-tmp",
        ".nom",
        content,
        true,
        CoreError::InvalidRelativeNomPath,
    )
}
