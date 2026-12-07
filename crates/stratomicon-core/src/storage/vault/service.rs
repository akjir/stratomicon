// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Core [`VaultService`] coordinator state, vault opening, and shared index/path helpers.

use std::fs;
use std::path::{Path, PathBuf};

use stratomicon_library::nom_base::{parse_nom_base_str, FileNode};
use stratomicon_library::{generate_unique_entity_id, is_valid_entity_id};
use stratomicon_plugin::ActiveCoreVaultSeed;
use stratomicon_ruleset::{validate, CompiledRegistry, ValidationReport};

use crate::error::CoreError;
use crate::nom::{
    build_nom_base_diagnostic, build_nom_diagnostic, find_entity_id_span, CreateEntityRequest,
    EntityDetail, IndexStats, NomDiagnostic,
};
use crate::runtime::{
    RelativeNomPath, RelativeVaultPath, VaultPath, INTERNAL_METADATA_DIRECTORY, NOM_EXTENSION,
};
use crate::storage::files::resolve_contained_vault_file_with_root;
use crate::storage::index::{VaultIndex, INDEX_FILE_NAME};

use super::helpers::{
    collect_ruleset_authoring_errors, derive_filename_stem_from_title, directory_has_nom_files,
    ensure_vault_directories, seed_vault_from_core_plugins, ExternalNomReconcile,
};

/// Coordinates canonical `.nom` file operations on disk with the disposable `SQLite` index.
pub struct VaultService {
    pub(super) canonical_root: PathBuf,
    pub(super) index: VaultIndex,
    pub(super) root_directory: PathBuf,
    pub(super) vault_path: VaultPath,
}

impl VaultService {
    /// Opens a local vault directory, optionally seeding validated Core plugin `.nom` seeds when empty,
    /// and incrementally synchronizes the disposable `SQLite` index using `registry` for `FieldRef` links.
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
        let canonical_root = fs::canonicalize(&root_directory)?;

        if !core_seeds.is_empty() && !directory_has_nom_files(&root_directory)? {
            seed_vault_from_core_plugins(&root_directory, core_seeds)?;
        }

        let database_path = root_directory
            .join(INTERNAL_METADATA_DIRECTORY)
            .join(INDEX_FILE_NAME);
        let mut index = VaultIndex::open(database_path)?;
        index.sync_from_vault_directory(&root_directory, registry)?;

        Ok(Self {
            canonical_root,
            index,
            root_directory,
            vault_path,
        })
    }

    /// Returns the validated vault path.
    #[must_use]
    pub const fn vault_path(&self) -> &VaultPath {
        &self.vault_path
    }

    /// Returns the cached canonical filesystem root directory of the open vault.
    #[must_use]
    pub(crate) fn canonical_root(&self) -> &Path {
        self.canonical_root.as_path()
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

    /// Returns aggregate entity, block, and link counts from the disposable `SQLite` index.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when the index query fails.
    pub(crate) fn get_index_stats(&self) -> Result<IndexStats, CoreError> {
        self.index.get_stats()
    }

    /// Returns the filesystem path of the active disposable `SQLite` index file.
    #[must_use]
    pub(crate) fn index_database_path(&self) -> &Path {
        self.index.database_path()
    }

    /// Returns true when `relative_path` resolves to a regular non-symlink file contained inside the vault.
    #[must_use]
    pub(crate) fn is_regular_contained_file(&self, relative_path: &RelativeVaultPath) -> bool {
        resolve_contained_vault_file_with_root(
            &self.canonical_root,
            &self.root_directory,
            relative_path,
        )
        .is_ok()
    }

    /// Returns the filesystem root directory of the open vault.
    #[must_use]
    pub(crate) fn root_directory(&self) -> &Path {
        self.root_directory.as_path()
    }

    /// Releases unused `SQLite` page cache memory and passively checkpoints WAL frames.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when `SQLite` fails to execute memory trim pragmas.
    pub(crate) fn trim_index_memory(&mut self) -> Result<(), CoreError> {
        self.index.trim_memory()
    }

    /// Resolves a validated relative `.nom` path against the vault root.
    pub(super) fn absolute_path_for(&self, relative_path: &RelativeNomPath) -> PathBuf {
        self.root_directory.join(relative_path.as_str())
    }

    /// Generates a vault-unique 10-character Base62 `<entity_id>`.
    pub(super) fn allocate_unique_entity_id(&self) -> Result<String, CoreError> {
        generate_unique_entity_id(|candidate| {
            self.index
                .find_relative_path(candidate)
                .ok()
                .flatten()
                .is_some()
        })
        .ok_or(CoreError::DuplicateEntityId)
    }

    /// Builds a complete [`EntityDetail`] from an already-parsed [`FileNode`] by validating Layer 2 once.
    pub(super) fn assemble_entity_detail(
        &self,
        relative_path: &RelativeNomPath,
        raw_nom: String,
        file: FileNode,
        registry: &CompiledRegistry,
    ) -> Result<EntityDetail, CoreError> {
        let validation = validate(&file, registry);
        self.assemble_entity_detail_with_validation(relative_path, raw_nom, file, validation)
    }

    /// Builds a complete [`EntityDetail`] reusing an already-computed Layer 2 [`ValidationReport`].
    pub(super) fn assemble_entity_detail_with_validation(
        &self,
        relative_path: &RelativeNomPath,
        raw_nom: String,
        file: FileNode,
        validation: ValidationReport,
    ) -> Result<EntityDetail, CoreError> {
        let backlinks = self.index.get_backlinks(&file.entity.id)?;
        let outgoing_links = self.index.get_outgoing_links(&file.entity.id)?;
        let stats = self.index.get_stats()?;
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
    pub(super) fn invalidate_indexed_path(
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
    pub(super) fn require_relative_path(
        &self,
        entity_id: &str,
    ) -> Result<RelativeNomPath, CoreError> {
        if !is_valid_entity_id(entity_id) {
            return Err(CoreError::InvalidIdentifier);
        }
        self.index
            .find_relative_path(entity_id)?
            .ok_or(CoreError::EntityNotFound)
    }

    /// Resolves an existing regular non-symlink `.nom` file strictly contained inside this vault.
    pub(super) fn resolve_contained_nom_file(
        &self,
        relative_path: &RelativeNomPath,
    ) -> Result<PathBuf, CoreError> {
        let vault_path = RelativeVaultPath::parse(relative_path.as_str())?;
        resolve_contained_vault_file_with_root(
            &self.canonical_root,
            &self.root_directory,
            &vault_path,
        )
    }

    /// Resolves either the user-requested relative path or `<sanitized_title>.nom` at vault root.
    pub(super) fn resolve_create_path(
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
        if fs::symlink_metadata(self.absolute_path_for(&parsed)).is_err() {
            return Ok(parsed);
        }
        Err(CoreError::TargetPathExists)
    }

    /// Validates raw `.nom` text against Layer 1 `NOM Base 1.0.0` and vault-wide entity ID uniqueness.
    pub(super) fn validate_layer1_for_path(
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
