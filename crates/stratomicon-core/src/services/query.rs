// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Strictly read-only catalog, search, folder, file listing, and vault snapshot service
//! ([`QueryService`]) over [`FileStore`] and [`IndexService`].

use std::cmp::Ordering;
use std::collections::HashMap;
use std::thread;

use stratomicon_ruleset::CompiledRegistry;

use crate::error::CoreError;
use crate::index_health::IndexHealthStatus;
use crate::nom::{EntitySummary, IndexStats};
use crate::query_engine::{QueryResult, VaultQuery};
use crate::runtime::RelativeFolderPath;
use crate::storage::files::{
    FileStore, VaultFileEntry, VaultFileFilter, VaultFilePage, DEFAULT_VAULT_FILES_PAGE_LIMIT,
    MAX_VAULT_FILES_PAGE_LIMIT,
};
use crate::storage::index::{
    encode_offset_cursor, resolve_pagination_offset, EntityFilter, EntityPage, EntityPathMetadata,
    IndexService, LinkGraph, LinkGraphRequest,
};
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
    pub(crate) fn new(open_vault: &'a OpenVault) -> Self {
        Self {
            files: open_vault.files(),
            index: open_vault.index(),
        }
    }

    /// Queries the entity-blind global or local `N`-hop link graph against the active index.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::IndexDegraded`], [`CoreError::InvalidIdentifier`],
    /// [`CoreError::InvalidQuery`], [`CoreError::EntityNotFound`], or [`CoreError::IndexFailure`].
    pub(crate) fn get_link_graph(
        &self,
        request: &LinkGraphRequest,
    ) -> Result<LinkGraph, CoreError> {
        self.index.get_link_graph(request)
    }

    /// Lists all indexed `.nom` entities up to `MAX_VAULT_FILES` without the search result cap.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::IndexDegraded`] or [`CoreError::IndexFailure`] when the query fails.
    pub(crate) fn list_all_entities(&self) -> Result<Vec<EntitySummary>, CoreError> {
        self.index.list_all_entities()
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

    /// Lists or searches indexed `.nom` entities matching `filter` with pagination metadata.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when the cursor is malformed or the `SQLite` query fails.
    pub(crate) fn list_entities_page(
        &self,
        filter: &EntityFilter,
    ) -> Result<EntityPage, CoreError> {
        self.index.list_entities_page(filter)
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
    /// complete indexed `.nom` entity metadata when `SQLite` is healthy (degrading gracefully to
    /// disk-only listings when the index is `Degraded`).
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when non-degraded index lookup or directory traversal fails.
    pub(crate) fn list_vault_files(&self) -> Result<Vec<VaultFileEntry>, CoreError> {
        let empty_meta: HashMap<&str, (&str, &str)> = HashMap::new();
        let (metadata_result, files_result) = thread::scope(|scope| {
            let files_store = self.files;
            let empty_meta_ref = &empty_meta;
            let fs_handle = scope.spawn(move || files_store.discover_files(empty_meta_ref));
            let meta_res = match self.index.list_entity_path_metadata() {
                Ok(entries) => Ok(entries),
                Err(CoreError::IndexDegraded) => Ok(Vec::new()),
                Err(error) => Err(error),
            };
            let fs_res = match fs_handle.join() {
                Ok(result) => result,
                Err(_) => files_store.discover_files(empty_meta_ref),
            };
            (meta_res, fs_res)
        });
        let metadata = metadata_result?;
        let mut files = files_result?;
        attach_sorted_entity_path_metadata_to_files(&mut files, metadata);
        Ok(files)
    }

    /// Lists a paginated, optionally folder-scoped slice of non-hidden regular vault files,
    /// discovering disk entries first and querying `SQLite` only for `.nom` files on the returned page.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when cursor or folder validation fails, index lookup errors, or I/O fails.
    pub(crate) fn list_vault_files_page(
        &self,
        filter: &VaultFileFilter,
    ) -> Result<VaultFilePage, CoreError> {
        let query = validate_vault_file_page_query(self.files, filter)?;
        paginate_vault_files_page(self.files, &query, |nom_paths| {
            match self.index.list_entity_path_metadata_for_paths(nom_paths) {
                Ok(entries) => Ok(entries),
                Err(CoreError::IndexDegraded) => Ok(Vec::new()),
                Err(error) => Err(error),
            }
        })
    }

    /// Executes a structured, schema-aware [`VaultQuery`] against the active index.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::IndexDegraded`], [`CoreError::InvalidQuery`], or
    /// [`CoreError::IndexFailure`].
    pub(crate) fn query_vault(
        &self,
        query: &VaultQuery,
        registry: &CompiledRegistry,
    ) -> Result<QueryResult, CoreError> {
        self.index.execute_vault_query(query, registry)
    }

    /// Builds a complete untruncated [`VaultSnapshot`] using a single directory walk for files and folders.
    ///
    /// When the `SQLite` index is `Degraded`, returns disk files and folders alongside an empty
    /// indexed entity list and the `Degraded` [`crate::IndexHealthSnapshot`] so `.nom` files remain
    /// directly accessible without crashing the vault view.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when non-degraded index queries or vault traversal fail.
    pub(crate) fn snapshot(&self) -> Result<VaultSnapshot, CoreError> {
        let index_health = self.index.health_snapshot();
        if self.index.is_degraded() {
            let empty_meta = HashMap::new();
            let (files, folders) = self.files.discover_files_and_folders(&empty_meta)?;
            let stats = IndexStats {
                index_status: IndexHealthStatus::Degraded,
                ..IndexStats::default()
            };
            return Ok(VaultSnapshot {
                entities: Vec::new(),
                files,
                folders,
                index_health,
                stats,
                vault_path: self.files.vault_path().as_str().to_owned(),
            });
        }

        let empty_meta: HashMap<&str, (&str, &str)> = HashMap::new();
        let (index_result, fs_result) = thread::scope(|scope| {
            let files_store = self.files;
            let empty_meta_ref = &empty_meta;
            let fs_handle =
                scope.spawn(move || files_store.discover_files_and_folders(empty_meta_ref));
            let index_res = self.index.list_all_entities_with_stats();
            let fs_res = match fs_handle.join() {
                Ok(result) => result,
                Err(_) => files_store.discover_files_and_folders(empty_meta_ref),
            };
            (index_res, fs_res)
        });
        let (entities, stats) = index_result?;
        let (mut files, folders) = fs_result?;
        attach_entity_metadata_to_files(&mut files, &entities);
        Ok(VaultSnapshot {
            entities,
            files,
            folders,
            index_health,
            stats,
            vault_path: self.files.vault_path().as_str().to_owned(),
        })
    }
}

/// Validated pagination and folder-scope parameters shared between [`QueryService`] and
/// [`super::read_service::CoreReadSession`] vault file listings.
pub(super) struct ValidatedVaultFilePageQuery {
    pub(super) folder_prefix: Option<RelativeFolderPath>,
    pub(super) limit: usize,
    pub(super) offset: usize,
    pub(super) recursive: bool,
}

/// Validates and clamps folder-scoped vault file pagination parameters against `files` exclusions.
///
/// # Errors
///
/// Returns [`CoreError`] when cursor syntax, folder path syntax, or exclusion checks fail.
pub(super) fn validate_vault_file_page_query(
    files: &FileStore,
    filter: &VaultFileFilter,
) -> Result<ValidatedVaultFilePageQuery, CoreError> {
    let limit = filter
        .limit
        .unwrap_or(DEFAULT_VAULT_FILES_PAGE_LIMIT)
        .clamp(1, MAX_VAULT_FILES_PAGE_LIMIT);
    let offset = resolve_pagination_offset(filter.cursor.as_deref(), filter.offset)?;
    let recursive = filter.recursive.unwrap_or(true);
    let folder_prefix = match filter
        .folder_prefix
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
    {
        Some(raw_prefix) => {
            let parsed = RelativeFolderPath::parse(raw_prefix)?;
            files.ensure_dir_not_excluded(parsed.as_str())?;
            Some(parsed)
        }
        None => None,
    };
    Ok(ValidatedVaultFilePageQuery {
        folder_prefix,
        limit,
        offset,
        recursive,
    })
}

/// Discovers scoped vault files, slices the requested page, and invokes `fetch_metadata` strictly
/// for the `.nom` paths present on that page (skipping `SQLite` entirely when the page holds zero
/// `.nom` files or `offset >= total_count`).
///
/// # Errors
///
/// Returns [`CoreError`] when filesystem discovery or `fetch_metadata` fails.
pub(super) fn paginate_vault_files_page(
    files: &FileStore,
    query: &ValidatedVaultFilePageQuery,
    fetch_metadata: impl FnOnce(&[&str]) -> Result<Vec<EntityPathMetadata>, CoreError>,
) -> Result<VaultFilePage, CoreError> {
    let empty_meta = HashMap::new();
    let mut all_entries = files.discover_files_scoped(
        query.folder_prefix.as_ref().map(RelativeFolderPath::as_str),
        query.recursive,
        &empty_meta,
    )?;
    let total_count = all_entries.len();
    if query.offset >= total_count {
        return Ok(VaultFilePage {
            has_more: false,
            items: Vec::new(),
            limit: query.limit,
            next_cursor: None,
            next_offset: None,
            offset: query.offset,
            total_count,
        });
    }
    let end_offset = query.offset.saturating_add(query.limit).min(total_count);
    let mut items: Vec<VaultFileEntry> = all_entries.drain(query.offset..end_offset).collect();
    let nom_paths: Vec<&str> = items
        .iter()
        .filter(|entry| entry.is_nom)
        .map(|entry| entry.relative_path.as_str())
        .collect();
    if !nom_paths.is_empty() {
        let mut metadata = fetch_metadata(&nom_paths)?;
        metadata.sort_unstable_by(|left, right| left.relative_path.cmp(&right.relative_path));
        attach_sorted_entity_path_metadata_to_files(&mut items, metadata);
    }
    let has_more = end_offset < total_count;
    let next_offset = has_more.then_some(end_offset);
    let next_cursor = next_offset.map(encode_offset_cursor);
    Ok(VaultFilePage {
        has_more,
        items,
        limit: query.limit,
        next_cursor,
        next_offset,
        offset: query.offset,
        total_count,
    })
}

/// Attaches indexed `.nom` entity IDs and directives onto already-discovered vault files.
pub(super) fn attach_entity_metadata_to_files(
    files: &mut [VaultFileEntry],
    entities: &[EntitySummary],
) {
    if entities.is_empty() || files.is_empty() {
        return;
    }
    let mut entity_meta_by_path: HashMap<&str, (&str, &str)> =
        HashMap::with_capacity(entities.len());
    for summary in entities {
        entity_meta_by_path.insert(
            summary.relative_path.as_str(),
            (summary.id.as_str(), summary.directive.as_str()),
        );
    }
    for entry in files {
        if !entry.is_nom {
            continue;
        }
        if let Some(&(entity_id, entity_directive)) =
            entity_meta_by_path.get(entry.relative_path.as_str())
        {
            entry.entity_id = Some(entity_id.to_owned());
            entry.entity_directive = Some(entity_directive.to_owned());
        }
    }
}

/// Merges `relative_path`-sorted indexed `.nom` metadata into `relative_path`-sorted discovered
/// vault files in linear `O(F + E)` time without allocating a `HashMap` or cloning strings.
pub(super) fn attach_sorted_entity_path_metadata_to_files(
    files: &mut [VaultFileEntry],
    metadata: Vec<EntityPathMetadata>,
) {
    if metadata.is_empty() || files.is_empty() {
        return;
    }
    let mut meta_iter = metadata.into_iter().peekable();
    for entry in files {
        if !entry.is_nom {
            continue;
        }
        while let Some(next_meta) = meta_iter.peek() {
            match next_meta
                .relative_path
                .as_str()
                .cmp(entry.relative_path.as_str())
            {
                Ordering::Less => {
                    let _ = meta_iter.next();
                }
                Ordering::Equal => {
                    if let Some(matched) = meta_iter.next() {
                        entry.entity_id = Some(matched.id);
                        entry.entity_directive = Some(matched.directive);
                    }
                    break;
                }
                Ordering::Greater => break,
            }
        }
    }
}
