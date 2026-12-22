// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Strictly read-only catalog, search, folder, file listing, and vault snapshot service
//! ([`QueryService`]) over [`FileStore`] and [`IndexService`].

use std::collections::HashMap;

use crate::error::CoreError;
use crate::nom::EntitySummary;
use crate::storage::files::{FileStore, VaultFileEntry};
use crate::storage::index::{EntityFilter, IndexService};
use crate::storage::vault::{OpenVault, VaultSnapshot};

/// Read-only query facade operating strictly on shared references to [`FileStore`] and [`IndexService`].
///
/// Compile-time borrow isolation guarantees that [`QueryService`] cannot mutate files on disk
/// or modify the `SQLite` index.
pub(crate) struct QueryService<'a> {
    files: &'a FileStore,
    index: &'a IndexService,
}

impl<'a> QueryService<'a> {
    /// Creates a read-only [`QueryService`] view over an active [`OpenVault`].
    #[must_use]
    pub(crate) const fn new(open_vault: &'a OpenVault) -> Self {
        Self {
            files: open_vault.files(),
            index: open_vault.index(),
        }
    }

    /// Lists or searches indexed `.nom` entities matching `filter`.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::IndexFailure`] when the `SQLite` query fails.
    pub(crate) fn list_entities(
        &self,
        filter: &EntityFilter,
    ) -> Result<Vec<EntitySummary>, CoreError> {
        self.index.list_entities(filter)
    }

    /// Lists all non-hidden relative folder paths currently present in the open vault.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when directory traversal or folder limits fail.
    pub(crate) fn list_folders(&self) -> Result<Vec<String>, CoreError> {
        self.files.discover_folders()
    }

    /// Lists all non-hidden regular files (`.nom` and non-`.nom`) in the open vault enriched with
    /// complete indexed `.nom` entity metadata.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when index lookup or directory traversal fails.
    pub(crate) fn list_vault_files(&self) -> Result<Vec<VaultFileEntry>, CoreError> {
        let metadata = self.index.list_entity_path_metadata()?;
        let mut entity_meta_by_path = HashMap::with_capacity(metadata.len());
        for entry in &metadata {
            entity_meta_by_path.insert(
                entry.relative_path.as_str(),
                (entry.id.as_str(), entry.directive.as_str()),
            );
        }
        self.files.discover_files(&entity_meta_by_path)
    }

    /// Builds a complete untruncated [`VaultSnapshot`] using a single directory walk for files and folders.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when index queries or vault traversal fail.
    pub(crate) fn snapshot(&self) -> Result<VaultSnapshot, CoreError> {
        let entities = self.index.list_all_entities()?;
        let mut entity_meta_by_path = HashMap::with_capacity(entities.len());
        for summary in &entities {
            entity_meta_by_path.insert(
                summary.relative_path.as_str(),
                (summary.id.as_str(), summary.directive.as_str()),
            );
        }
        let (files, folders) = self
            .files
            .discover_files_and_folders(&entity_meta_by_path)?;
        let stats = self.index.get_stats()?;
        Ok(VaultSnapshot {
            entities,
            files,
            folders,
            stats,
            vault_path: self.files.vault_path().as_str().to_owned(),
        })
    }
}
