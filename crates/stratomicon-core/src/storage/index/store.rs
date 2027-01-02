// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Low-level `SQLite` v9 index connection and transaction layer ([`VaultIndex`]).

use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::ffi::OsString;
use std::fs::{self, OpenOptions};
use std::io::{Error as IoError, ErrorKind};
use std::path::{Path, PathBuf};
use std::sync::{Mutex, MutexGuard};
use std::thread;
use std::time::Duration;

use rayon::prelude::{IntoParallelRefIterator, ParallelIterator};
use rusqlite::types::{Type as SqlType, Value as SqlValue, ValueRef};
use rusqlite::{
    params, params_from_iter, Connection, ErrorCode, OpenFlags, OptionalExtension, Row, Transaction,
};
use stratomicon_library::nom_base::FileNode;
use stratomicon_library::{rewrite_relative_path_prefix, PathExclusionSet};
use stratomicon_ruleset::{CompiledRegistry, ValidationReport};

use crate::error::CoreError;
use crate::fs_util::{is_symlink_or_reparse_point, open_regular_file_nofollow, FileStatSignature};
use crate::index_health::IndexHealthStatus;
use crate::logging::DeferredLogQueue;
use crate::nom::{BacklinkEntry, EntitySummary, IndexStats, OutgoingLinkEntry};
use crate::query_engine::{QueryResult, VaultQuery};
use crate::runtime::RelativeNomPath;
use crate::storage::file_tags::{
    PreparedVaultFileTags, VaultFileTagDetail, VaultFileTagFilter, VaultFileTagsListing,
};

use super::extract::{
    contained_nom_file_has_entity_id, prepare_entity_rows_with_validation,
    prepare_repaired_nom_entry,
};
use super::file_tags_index::{
    delete_vault_file_tags_on_connection, delete_vault_file_tags_under_folder_on_connection,
    find_image_paths_referencing_sidecar, insert_extracted_chunks_in_tx,
    query_vault_file_tags_by_path, query_vault_file_tags_listing,
    rename_vault_file_tags_folder_on_connection, upsert_vault_file_tags_on_connection,
    validate_lookup_relative_path,
};
use super::fingerprint::compute_ruleset_fingerprint;
use super::graph::{
    query_link_graph, GraphQueryCaches, LinkGraph, LinkGraphRequest, VaultGraphTotals,
};
use super::query::{
    attach_all_entity_fields_single_pass, attach_fields_to_summaries, build_count_entities_query,
    build_list_entities_query, collect_rows, folder_prefix_bounds, map_backlink_row,
    map_entity_summary_row, map_outgoing_link_row, query_count, query_directive_counts,
    validate_entity_filter,
};
use super::query_engine_exec::execute_vault_query_on_connection;
use super::schema::{
    discover_vault_entries, encode_offset_cursor, ensure_safe_internal_metadata_dir,
    lowercase_ascii_fast, register_unicode_lower_function, resolve_pagination_offset,
    run_bounded_parallel, wrap_sqlite_error, DiscoveredImageEntry, DiscoveredNomFile, EntityFilter,
    EntityPage, EntityPathMetadata, InsertStatements, PreparedBlockFieldRow, PreparedBlockRow,
    PreparedEntityRows, ReadSnapshotGuard, EXCLUSION_FINGERPRINT_META_KEY, INDEX_BATCH_SIZE,
    INDEX_CONNECTION_PRAGMAS_SQL, INDEX_READ_ONLY_PRAGMAS_SQL, INDEX_RESET_SQL,
    INDEX_SCHEMA_VERSION, INDEX_SECONDARY_INDEXES_SQL, INDEX_STAGING_BULK_PRAGMAS_SQL,
    INDEX_TABLES_SQL, MAX_SEARCH_RESULTS, MAX_VAULT_FILES, RULESET_FINGERPRINT_META_KEY,
};
use super::sync::{
    rebuild_connection_from_vault_directory, rebuild_staging_bulk_from_vault_directory,
    sync_connection_from_vault_directory, sync_connection_with_discovered,
};

/// Default `SQLite` busy wait timeout (milliseconds) restored after non-blocking WAL checkpoints.
const INDEX_BUSY_TIMEOUT_MS: u64 = 5_000;

/// Minimum block count triggering incremental `blocks`/`block_fields` diff updates on in-place
/// entity saves instead of full child-table delete-and-reinsert.
const LARGE_ENTITY_BLOCK_DIFF_THRESHOLD: usize = 128;

/// Maximum relative `.nom` paths bound per chunked `IN (?, ...)` metadata lookup.
const PATH_METADATA_CHUNK_SIZE: usize = 200;

/// Read-only `SQLite` WAL query connection strictly enforcing `SQLITE_OPEN_READ_ONLY` and
/// `PRAGMA query_only = ON` so parallel reader threads can never mutate the disposable cache.
pub(crate) struct ReadOnlyVaultIndex {
    inner: VaultIndex,
}

impl ReadOnlyVaultIndex {
    /// Opens a read-only `SQLite` WAL handle against an existing initialized index at `database_path`.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::IndexFailure`] when the database file cannot be opened read-only or
    /// read-only pragmas fail.
    pub(crate) fn open(database_path: &Path) -> Result<Self, CoreError> {
        let resolved_path = prepare_safe_sqlite_open_path(database_path, false, true)?;
        let flags = OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX;
        let connection =
            Connection::open_with_flags(&resolved_path, flags).map_err(wrap_sqlite_error)?;
        connection
            .execute_batch(INDEX_READ_ONLY_PRAGMAS_SQL)
            .map_err(wrap_sqlite_error)?;
        register_unicode_lower_function(&connection)?;
        Ok(Self {
            inner: VaultIndex::from_connection(connection),
        })
    }

    /// Executes `operation` inside a single consistent `SQLite` WAL read-only snapshot transaction
    /// (`BEGIN` / `COMMIT`, auto-rolled back on error) so multi-statement reads observe one atomic view.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when starting/committing the read transaction or `operation` fails.
    pub(crate) fn with_read_snapshot<T>(
        &self,
        operation: impl FnOnce(&Self) -> Result<T, CoreError>,
    ) -> Result<T, CoreError> {
        let snapshot = ReadSnapshotGuard::begin(&self.inner.connection)?;
        let value = operation(self)?;
        snapshot.finish()?;
        Ok(value)
    }

    /// Executes a structured, schema-aware [`VaultQuery`] strictly read-only over this WAL handle.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::InvalidQuery`] or [`CoreError::IndexFailure`].
    pub(crate) fn execute_vault_query(
        &self,
        query: &VaultQuery,
        registry: &CompiledRegistry,
        index_status: IndexHealthStatus,
    ) -> Result<QueryResult, CoreError> {
        self.inner
            .execute_vault_query(query, registry, index_status)
    }

    /// Looks up the current relative `.nom` path for a stable entity ID.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::IndexFailure`] or path validation error.
    pub(crate) fn find_relative_path(
        &self,
        entity_id: &str,
    ) -> Result<Option<RelativeNomPath>, CoreError> {
        self.inner.find_relative_path(entity_id)
    }

    /// Lists all incoming backlinks targeting `target_entity_id`.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::IndexFailure`] if the `SQLite` lookup fails.
    pub(crate) fn get_backlinks(
        &self,
        target_entity_id: &str,
    ) -> Result<Vec<BacklinkEntry>, CoreError> {
        self.inner.get_backlinks(target_entity_id)
    }

    /// Queries the entity-blind global or local `N`-hop link graph over this read-only WAL handle.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::InvalidIdentifier`], [`CoreError::InvalidQuery`],
    /// [`CoreError::EntityNotFound`], or [`CoreError::IndexFailure`].
    pub(crate) fn get_link_graph(
        &self,
        request: &LinkGraphRequest,
        index_status: IndexHealthStatus,
    ) -> Result<LinkGraph, CoreError> {
        self.inner.get_link_graph(request, index_status)
    }

    /// Lists all outgoing links emitted by `source_entity_id` with live target resolution.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::IndexFailure`] if the `SQLite` lookup fails.
    pub(crate) fn get_outgoing_links(
        &self,
        source_entity_id: &str,
    ) -> Result<Vec<OutgoingLinkEntry>, CoreError> {
        self.inner.get_outgoing_links(source_entity_id)
    }

    /// Computes aggregate entity, per-directive, block, and link counts from the index.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::IndexFailure`] if the `SQLite` aggregation fails.
    pub(crate) fn get_stats(&self) -> Result<IndexStats, CoreError> {
        self.inner.get_stats()
    }

    /// Lists all indexed entities up to [`MAX_VAULT_FILES`] together with aggregate [`IndexStats`]
    /// inside a single consistent `SQLite` WAL read snapshot transaction without scanning `entities`
    /// multiple times.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::IndexFailure`] if the `SQLite` query fails.
    pub(crate) fn list_all_entities_with_stats(
        &self,
    ) -> Result<(Vec<EntitySummary>, IndexStats), CoreError> {
        self.inner.list_all_entities_with_stats()
    }

    /// Lists or searches indexed entities matching `filter`.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::InvalidIdentifier`], [`CoreError::InvalidQuery`], or
    /// [`CoreError::IndexFailure`].
    pub(crate) fn list_entities(
        &self,
        filter: &EntityFilter,
    ) -> Result<Vec<EntitySummary>, CoreError> {
        self.inner.list_entities(filter)
    }

    /// Lists or searches indexed entities matching `filter` with deterministic pagination metadata.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::InvalidIdentifier`], [`CoreError::InvalidQuery`], or
    /// [`CoreError::IndexFailure`].
    pub(crate) fn list_entities_page(
        &self,
        filter: &EntityFilter,
    ) -> Result<EntityPage, CoreError> {
        self.inner.list_entities_page(filter)
    }

    /// Lists lightweight `(relative_path, id, directive)` metadata for every indexed `.nom` entity.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::IndexFailure`] if the `SQLite` query fails.
    pub(crate) fn list_entity_path_metadata(&self) -> Result<Vec<EntityPathMetadata>, CoreError> {
        self.inner.list_entity_path_metadata()
    }

    /// Lists lightweight `(relative_path, id, directive)` metadata strictly for `relative_paths`
    /// using chunked `IN (?, ...)` lookups against the `UNIQUE(relative_path)` B-tree index.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::IndexFailure`] if the `SQLite` query fails.
    pub(crate) fn list_entity_path_metadata_for_paths(
        &self,
        relative_paths: &[&str],
    ) -> Result<Vec<EntityPathMetadata>, CoreError> {
        self.inner
            .list_entity_path_metadata_for_paths(relative_paths)
    }

    /// Releases unused `SQLite` page cache allocations on this pooled read-only handle.
    pub(crate) fn shrink_memory(&self) {
        let _ = self.inner.connection.execute_batch("PRAGMA shrink_memory;");
    }

    /// Queries indexed hierarchical image tags for one vault-relative image path.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::InvalidRelativeVaultPath`] or [`CoreError::IndexFailure`].
    pub(crate) fn get_vault_file_tags(
        &self,
        relative_path: &str,
    ) -> Result<Option<VaultFileTagDetail>, CoreError> {
        self.inner.get_vault_file_tags(relative_path)
    }

    /// Lists indexed image tag summaries and rolled-up hierarchical counts matching `filter`.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::InvalidRelativeFolderPath`], [`CoreError::InvalidQuery`], or
    /// [`CoreError::IndexFailure`].
    pub(crate) fn list_vault_file_tags(
        &self,
        filter: &VaultFileTagFilter,
        index_status: IndexHealthStatus,
    ) -> Result<VaultFileTagsListing, CoreError> {
        self.inner.list_vault_file_tags(filter, index_status)
    }

    /// Executes an arbitrary read-only SQL check in unit tests to verify `PRAGMA query_only = ON`.
    #[cfg(test)]
    pub(crate) fn execute_test_sql(&self, sql: &str) -> Result<(), rusqlite::Error> {
        self.inner.connection.execute_batch(sql)
    }
}

/// Optional validation reuse and case-aliased replacement eviction for single-entity upserts.
#[derive(Clone, Copy, Default)]
pub(super) struct EntityUpsertOptions<'a> {
    pub(super) replaced_entity_id: Option<&'a str>,
    pub(super) validation: Option<&'a ValidationReport>,
}

/// Borrowed inputs for single-transaction folder relocation reconciliation on [`VaultIndex`].
pub(super) struct FolderRelocationReconcileInput<'a> {
    pub(super) canonical_root: &'a Path,
    pub(super) discovered_images: &'a [DiscoveredImageEntry],
    pub(super) discovered_nom: &'a [DiscoveredNomFile],
    pub(super) exclusions: &'a PathExclusionSet,
    pub(super) registry: &'a CompiledRegistry,
    pub(super) source_folder: &'a str,
    pub(super) target_folder: &'a str,
    pub(super) vault_root: &'a Path,
}

/// Manages the local disposable `SQLite` cache for a single Stratomicon vault.
pub struct VaultIndex {
    connection: Connection,
    graph_totals_cache: Mutex<Option<(i64, VaultGraphTotals)>>,
    is_staging_bulk: bool,
    staging_file_path: Option<PathBuf>,
    stats_cache: Mutex<Option<(i64, IndexStats)>>,
}

impl VaultIndex {
    /// Wraps an initialized `SQLite` [`Connection`] with empty write-invalidated aggregate caches.
    #[must_use]
    const fn from_connection(connection: Connection) -> Self {
        Self {
            connection,
            graph_totals_cache: Mutex::new(None),
            is_staging_bulk: false,
            staging_file_path: None,
            stats_cache: Mutex::new(None),
        }
    }

    /// Opens or initializes the disposable `SQLite` index at `database_path`.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when the parent directory or `SQLite` schema cannot be initialized.
    pub fn open(database_path: &Path) -> Result<Self, CoreError> {
        let resolved_path = prepare_safe_sqlite_open_path(database_path, true, false)?;
        let flags = OpenFlags::SQLITE_OPEN_READ_WRITE
            | OpenFlags::SQLITE_OPEN_CREATE
            | OpenFlags::SQLITE_OPEN_NO_MUTEX;
        let connection =
            Connection::open_with_flags(&resolved_path, flags).map_err(wrap_sqlite_error)?;
        connection
            .execute_batch(INDEX_CONNECTION_PRAGMAS_SQL)
            .map_err(wrap_sqlite_error)?;
        register_unicode_lower_function(&connection)?;
        initialize_index_schema(&connection)?;
        Ok(Self::from_connection(connection))
    }

    /// Opens a fresh private staging `SQLite` database using ephemeral bulk-build pragmas
    /// (`journal_mode = OFF`, `synchronous = OFF`, `locking_mode = EXCLUSIVE`) and tables only
    /// (deferring secondary index creation until after bulk row loading).
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when the parent directory or `SQLite` tables cannot be initialized.
    pub(crate) fn open_staging_bulk(database_path: &Path) -> Result<Self, CoreError> {
        let resolved_path = prepare_safe_sqlite_open_path(database_path, true, false)?;
        let flags = OpenFlags::SQLITE_OPEN_READ_WRITE
            | OpenFlags::SQLITE_OPEN_CREATE
            | OpenFlags::SQLITE_OPEN_NO_MUTEX;
        let connection =
            Connection::open_with_flags(&resolved_path, flags).map_err(wrap_sqlite_error)?;
        connection
            .execute_batch(INDEX_STAGING_BULK_PRAGMAS_SQL)
            .map_err(wrap_sqlite_error)?;
        register_unicode_lower_function(&connection)?;
        connection
            .execute_batch(INDEX_TABLES_SQL)
            .map_err(wrap_sqlite_error)?;
        connection
            .pragma_update(None, "user_version", INDEX_SCHEMA_VERSION)
            .map_err(wrap_sqlite_error)?;
        Ok(Self {
            connection,
            graph_totals_cache: Mutex::new(None),
            is_staging_bulk: true,
            staging_file_path: Some(resolved_path),
            stats_cache: Mutex::new(None),
        })
    }

    /// Bulk-populates a fresh staging database from `vault_root` before creating secondary indexes.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when scanning, inserting, creating indexes, or analyzing fails.
    pub(crate) fn rebuild_staging_bulk_from_vault_directory(
        &mut self,
        vault_root: &Path,
        registry: &CompiledRegistry,
        exclusions: &PathExclusionSet,
        log_queue: Option<&DeferredLogQueue>,
    ) -> Result<IndexStats, CoreError> {
        self.rebuild_staging_bulk_no_stats(vault_root, registry, exclusions, log_queue)?;
        self.get_stats()
    }

    /// Bulk-populates a fresh staging database from `vault_root` without executing post-build
    /// aggregate count queries (used when the caller will immediately open and snapshot the index).
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when scanning, inserting, creating indexes, or analyzing fails.
    pub(crate) fn rebuild_staging_bulk_no_stats(
        &mut self,
        vault_root: &Path,
        registry: &CompiledRegistry,
        exclusions: &PathExclusionSet,
        log_queue: Option<&DeferredLogQueue>,
    ) -> Result<(), CoreError> {
        self.invalidate_caches();
        rebuild_staging_bulk_from_vault_directory(
            &mut self.connection,
            vault_root,
            registry,
            exclusions,
            log_queue,
        )?;
        self.invalidate_caches();
        Ok(())
    }

    /// Applies pre-validated `(entity_id, new_relative_path)` rewrites inside one atomic transaction.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::IndexFailure`] when the `SQLite` transaction fails.
    pub fn apply_folder_prefix_rename(
        &mut self,
        updates: &[(String, RelativeNomPath)],
    ) -> Result<(), CoreError> {
        if updates.is_empty() {
            return Ok(());
        }
        self.invalidate_caches();
        let transaction = self.connection.transaction().map_err(wrap_sqlite_error)?;
        {
            let mut entity_stmt = transaction
                .prepare(
                    "UPDATE entities
                     SET relative_path = ?1, relative_path_lower = ?2, title_plain = ?3
                     WHERE id = ?4",
                )
                .map_err(wrap_sqlite_error)?;
            let mut fts_stmt = transaction
                .prepare(
                    "UPDATE entity_search_fts
                     SET relative_path = ?1, title_plain = ?2
                     WHERE rowid = (SELECT rowid FROM entities WHERE id = ?3)",
                )
                .map_err(wrap_sqlite_error)?;
            for (entity_id, new_relative_path) in updates {
                let lowered_path = new_relative_path.as_str().to_lowercase();
                entity_stmt
                    .execute(params![
                        new_relative_path.as_str(),
                        lowered_path,
                        new_relative_path.title(),
                        entity_id
                    ])
                    .map_err(wrap_sqlite_error)?;
                fts_stmt
                    .execute(params![
                        lowered_path,
                        new_relative_path.title().to_lowercase(),
                        entity_id
                    ])
                    .map_err(wrap_sqlite_error)?;
            }
        }
        transaction.commit().map_err(wrap_sqlite_error)?;
        self.invalidate_caches();
        Ok(())
    }

    /// Runs a lightweight `PRAGMA quick_check(1)` integrity check against the active `SQLite` database.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::IndexFailure`] when the database reports corruption or fails the check.
    pub(crate) fn check_integrity(&self) -> Result<(), CoreError> {
        let result: String = self
            .connection
            .query_row("PRAGMA quick_check(1)", [], |row| row.get(0))
            .map_err(wrap_sqlite_error)?;
        if result.eq_ignore_ascii_case("ok") {
            return Ok(());
        }
        Err(CoreError::IndexFailure(Box::new(std::io::Error::other(
            "SQLite quick_check reported index corruption.",
        ))))
    }

    /// Removes all indexed entities located directly or recursively inside `folder_prefix` using
    /// an exact B-tree prefix range on `UNIQUE(relative_path)`.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::IndexFailure`] if `SQLite` fails to delete matching rows.
    pub fn delete_entities_in_folder(&mut self, folder_prefix: &str) -> Result<usize, CoreError> {
        self.invalidate_caches();
        let (lower, upper) = folder_prefix_bounds(folder_prefix);
        let transaction = self.connection.transaction().map_err(wrap_sqlite_error)?;
        let deleted = {
            let mut statement = transaction
                .prepare("DELETE FROM entities WHERE relative_path >= ?1 AND relative_path < ?2")
                .map_err(wrap_sqlite_error)?;
            statement
                .execute(params![lower, upper])
                .map_err(wrap_sqlite_error)?
        };
        transaction.commit().map_err(wrap_sqlite_error)?;
        self.invalidate_caches();
        Ok(deleted)
    }

    /// Removes a single entity and its cascaded field, block, and link rows from the index.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::IndexFailure`] if `SQLite` fails to delete the rows.
    pub fn delete_entity(&mut self, entity_id: &str) -> Result<(), CoreError> {
        self.invalidate_caches();
        let transaction = self.connection.transaction().map_err(wrap_sqlite_error)?;
        {
            let mut statement = transaction
                .prepare("DELETE FROM entities WHERE id = ?1")
                .map_err(wrap_sqlite_error)?;
            statement
                .execute(params![entity_id])
                .map_err(wrap_sqlite_error)?;
        }
        transaction.commit().map_err(wrap_sqlite_error)?;
        self.invalidate_caches();
        Ok(())
    }

    /// Executes a structured, schema-aware [`VaultQuery`] against the indexed vault tables.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::InvalidQuery`] on invalid query structure/limits or
    /// [`CoreError::IndexFailure`] on `SQLite` execution failure.
    pub(crate) fn execute_vault_query(
        &self,
        query: &VaultQuery,
        registry: &CompiledRegistry,
        index_status: IndexHealthStatus,
    ) -> Result<QueryResult, CoreError> {
        execute_vault_query_on_connection(&self.connection, query, registry, index_status)
    }

    /// Lists all indexed `(entity_id, relative_path)` rows whose normalized path matches
    /// `relative_path` case-insensitively via the covering `idx_entities_relative_path_lower` index.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::IndexFailure`] or [`CoreError::InvalidRelativeNomPath`] on failure.
    pub(crate) fn find_entities_by_path_case_insensitive(
        &self,
        relative_path: &str,
    ) -> Result<Vec<(String, RelativeNomPath)>, CoreError> {
        let lowered_path = relative_path.to_lowercase();
        let mut statement = self
            .connection
            .prepare(
                "SELECT id, relative_path
                 FROM entities
                 WHERE relative_path_lower = ?1
                 ORDER BY relative_path ASC",
            )
            .map_err(wrap_sqlite_error)?;
        let rows = statement
            .query_map(params![lowered_path], |row| {
                Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
            })
            .map_err(wrap_sqlite_error)?;
        let raw_entries = collect_rows(rows)?;
        let mut parsed = Vec::with_capacity(raw_entries.len());
        for (entity_id, path_string) in raw_entries {
            parsed.push((entity_id, RelativeNomPath::parse(&path_string)?));
        }
        Ok(parsed)
    }

    /// Looks up the stable entity ID associated with a normalized relative `.nom` path.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::IndexFailure`] if the `SQLite` lookup fails.
    pub fn find_entity_id_by_path(&self, relative_path: &str) -> Result<Option<String>, CoreError> {
        let mut statement = self
            .connection
            .prepare("SELECT id FROM entities WHERE relative_path = ?1")
            .map_err(wrap_sqlite_error)?;
        statement
            .query_row(params![relative_path], |row| row.get(0))
            .optional()
            .map_err(wrap_sqlite_error)
    }

    /// Looks up `(entity_id, revision)` associated with a normalized relative `.nom` path.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::IndexFailure`] if the `SQLite` lookup fails.
    pub(crate) fn find_entity_revision_by_path(
        &self,
        relative_path: &str,
    ) -> Result<Option<(String, String)>, CoreError> {
        let mut statement = self
            .connection
            .prepare("SELECT id, revision FROM entities WHERE relative_path = ?1")
            .map_err(wrap_sqlite_error)?;
        statement
            .query_row(params![relative_path], |row| Ok((row.get(0)?, row.get(1)?)))
            .optional()
            .map_err(wrap_sqlite_error)
    }

    /// Looks up the current relative `.nom` path for a stable entity ID.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::IndexFailure`] if the `SQLite` lookup fails.
    pub fn find_relative_path(
        &self,
        entity_id: &str,
    ) -> Result<Option<RelativeNomPath>, CoreError> {
        let mut statement = self
            .connection
            .prepare("SELECT relative_path FROM entities WHERE id = ?1")
            .map_err(wrap_sqlite_error)?;
        let raw_path: Option<String> = statement
            .query_row(params![entity_id], |row| row.get(0))
            .optional()
            .map_err(wrap_sqlite_error)?;

        match raw_path {
            Some(path_string) => RelativeNomPath::parse(&path_string).map(Some),
            None => Ok(None),
        }
    }

    /// Lists all incoming backlinks targeting `target_entity_id`.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::IndexFailure`] if the `SQLite` lookup fails.
    pub fn get_backlinks(&self, target_entity_id: &str) -> Result<Vec<BacklinkEntry>, CoreError> {
        let mut statement = self
            .connection
            .prepare(
                "SELECT
                    l.source_entity_id,
                    e.title_plain,
                    e.relative_path,
                    l.source_block_path,
                    l.source_field,
                    l.link_kind,
                    l.label
                 FROM links l
                 INNER JOIN entities e ON e.id = l.source_entity_id
                 WHERE l.target_entity_id = ?1
                 ORDER BY e.title_plain COLLATE NOCASE ASC, l.source_entity_id ASC, l.source_field ASC",
            )
            .map_err(wrap_sqlite_error)?;

        let rows = statement
            .query_map(params![target_entity_id], map_backlink_row)
            .map_err(wrap_sqlite_error)?;
        collect_rows(rows)
    }

    /// Queries the entity-blind global or local `N`-hop link graph from the indexed tables.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::InvalidIdentifier`], [`CoreError::InvalidQuery`],
    /// [`CoreError::EntityNotFound`], or [`CoreError::IndexFailure`].
    pub(crate) fn get_link_graph(
        &self,
        request: &LinkGraphRequest,
        index_status: IndexHealthStatus,
    ) -> Result<LinkGraph, CoreError> {
        let caches = GraphQueryCaches {
            graph_totals: &self.graph_totals_cache,
            stats: &self.stats_cache,
        };
        query_link_graph(&self.connection, request, index_status, &caches)
    }

    /// Lists all outgoing links emitted by `source_entity_id` with live target resolution.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::IndexFailure`] if the `SQLite` lookup fails.
    pub fn get_outgoing_links(
        &self,
        source_entity_id: &str,
    ) -> Result<Vec<OutgoingLinkEntry>, CoreError> {
        let mut statement = self
            .connection
            .prepare(
                "SELECT
                    l.source_block_path,
                    l.source_field,
                    l.link_kind,
                    l.target_entity_id,
                    l.target_block_path,
                    l.label,
                    e.title_plain,
                    e.relative_path
                 FROM links l
                 LEFT JOIN entities e ON e.id = l.target_entity_id
                 WHERE l.source_entity_id = ?1
                 ORDER BY l.rowid ASC",
            )
            .map_err(wrap_sqlite_error)?;

        let rows = statement
            .query_map(params![source_entity_id], map_outgoing_link_row)
            .map_err(wrap_sqlite_error)?;
        collect_rows(rows)
    }

    /// Computes aggregate entity, per-directive, block, and link counts from the index,
    /// reusing a write-invalidated / `PRAGMA data_version`-validated cache on repeated reads.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::IndexFailure`] if the `SQLite` aggregation fails.
    pub fn get_stats(&self) -> Result<IndexStats, CoreError> {
        let snapshot = ReadSnapshotGuard::begin(&self.connection)?;
        let data_version = self.query_data_version()?;
        {
            let cached = lock_unpoisoned(&self.stats_cache);
            if let Some((version, ref stats)) = *cached {
                if version == data_version {
                    let cloned = stats.clone();
                    drop(cached);
                    snapshot.finish()?;
                    return Ok(cloned);
                }
            }
        }

        let stats = self.query_stats_in_snapshot()?;
        {
            let mut cached = lock_unpoisoned(&self.stats_cache);
            *cached = Some((data_version, stats.clone()));
        }
        snapshot.finish()?;
        Ok(stats)
    }

    /// Computes fresh aggregate [`IndexStats`] directly from `SQLite` inside an active snapshot.
    fn query_stats_in_snapshot(&self) -> Result<IndexStats, CoreError> {
        let entity_count = query_count(&self.connection, "SELECT COUNT(*) FROM entities")?;
        let block_count = query_count(&self.connection, "SELECT COUNT(*) FROM blocks")?;
        let link_count = query_count(&self.connection, "SELECT COUNT(*) FROM links")?;
        let broken_link_count = query_count(
            &self.connection,
            "SELECT COUNT(*) FROM links l
             LEFT JOIN entities e ON e.id = l.target_entity_id
             WHERE e.id IS NULL",
        )?;
        let entity_counts_by_directive = query_directive_counts(&self.connection)?;

        Ok(IndexStats {
            block_count,
            broken_link_count,
            entity_count,
            entity_counts_by_directive,
            index_status: IndexHealthStatus::Current,
            link_count,
        })
    }

    /// Reads `PRAGMA data_version` to detect external/WAL commits on pooled read connections.
    fn query_data_version(&self) -> Result<i64, CoreError> {
        self.connection
            .query_row("PRAGMA data_version", [], |row| row.get(0))
            .map_err(wrap_sqlite_error)
    }

    /// Clears write-invalidated aggregate stats and link-graph total caches.
    fn invalidate_caches(&self) {
        *lock_unpoisoned(&self.stats_cache) = None;
        *lock_unpoisoned(&self.graph_totals_cache) = None;
    }

    /// Returns true when the stored `SQLite` exclusion fingerprint matches `exclusions`
    /// (treating an absent metadata key as current when `exclusions` is empty for backward compatibility).
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::IndexFailure`] when reading `index_meta` fails.
    pub(crate) fn is_exclusion_fingerprint_current(
        &self,
        exclusions: &PathExclusionSet,
    ) -> Result<bool, CoreError> {
        let mut statement = self
            .connection
            .prepare("SELECT value FROM index_meta WHERE key = ?1")
            .map_err(wrap_sqlite_error)?;
        let stored: Option<String> = statement
            .query_row(params![EXCLUSION_FINGERPRINT_META_KEY], |row| row.get(0))
            .optional()
            .map_err(wrap_sqlite_error)?;
        Ok(match stored.as_deref() {
            Some(value) => value == exclusions.fingerprint(),
            None => exclusions.is_empty(),
        })
    }

    /// Returns true when the stored `SQLite` ruleset fingerprint matches the active `registry`.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::IndexFailure`] when reading `index_meta` fails.
    pub(crate) fn is_ruleset_fingerprint_current(
        &self,
        registry: &CompiledRegistry,
    ) -> Result<bool, CoreError> {
        let expected = compute_ruleset_fingerprint(registry);
        let mut statement = self
            .connection
            .prepare("SELECT value FROM index_meta WHERE key = ?1")
            .map_err(wrap_sqlite_error)?;
        let stored: Option<String> = statement
            .query_row(params![RULESET_FINGERPRINT_META_KEY], |row| row.get(0))
            .optional()
            .map_err(wrap_sqlite_error)?;
        Ok(stored.as_deref() == Some(expected.as_str()))
    }

    /// Lists all indexed entities up to [`MAX_VAULT_FILES`] for full vault snapshots without
    /// applying the [`MAX_SEARCH_RESULTS`] search cap.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::IndexFailure`] if the `SQLite` query fails.
    pub fn list_all_entities(&self) -> Result<Vec<EntitySummary>, CoreError> {
        let snapshot = ReadSnapshotGuard::begin(&self.connection)?;
        let summaries = query_all_entity_summaries(&self.connection)?;
        snapshot.finish()?;
        Ok(summaries)
    }

    /// Lists all indexed entities up to [`MAX_VAULT_FILES`] together with aggregate [`IndexStats`]
    /// inside a single consistent `SQLite` read snapshot transaction, deriving `entity_count` and
    /// `entity_counts_by_directive` directly from the fetched rows to avoid redundant `entities` scans.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::IndexFailure`] if any `SQLite` query fails.
    pub fn list_all_entities_with_stats(
        &self,
    ) -> Result<(Vec<EntitySummary>, IndexStats), CoreError> {
        let snapshot = ReadSnapshotGuard::begin(&self.connection)?;
        let summaries = query_all_entity_summaries(&self.connection)?;
        let mut entity_counts_by_directive: BTreeMap<String, usize> = BTreeMap::new();
        for summary in &summaries {
            if let Some(count) = entity_counts_by_directive.get_mut(summary.directive.as_str()) {
                *count = count.saturating_add(1);
            } else {
                entity_counts_by_directive.insert(summary.directive.clone(), 1);
            }
        }
        let (block_count, link_count, broken_link_count) = if summaries.is_empty() {
            (0, 0, 0)
        } else {
            let block_count = query_count(&self.connection, "SELECT COUNT(*) FROM blocks")?;
            let link_count = query_count(&self.connection, "SELECT COUNT(*) FROM links")?;
            let broken_link_count = if link_count == 0 {
                0
            } else {
                query_count(
                    &self.connection,
                    "SELECT COUNT(*) FROM links l
                     LEFT JOIN entities e ON e.id = l.target_entity_id
                     WHERE e.id IS NULL",
                )?
            };
            (block_count, link_count, broken_link_count)
        };
        let stats = IndexStats {
            block_count,
            broken_link_count,
            entity_count: summaries.len(),
            entity_counts_by_directive,
            index_status: IndexHealthStatus::Current,
            link_count,
        };
        if summaries.len() < MAX_VAULT_FILES {
            if let Ok(data_version) = self.query_data_version() {
                *lock_unpoisoned(&self.stats_cache) = Some((data_version, stats.clone()));
            }
        }
        snapshot.finish()?;
        let _ = self.connection.execute_batch("PRAGMA shrink_memory;");
        Ok((summaries, stats))
    }

    /// Lists or searches indexed entities matching `filter` (clamped to [`MAX_SEARCH_RESULTS`]).
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::InvalidIdentifier`] on malformed pagination cursor,
    /// [`CoreError::InvalidQuery`] on invalid search query bounds or NUL bytes, or
    /// [`CoreError::IndexFailure`] if the `SQLite` query fails.
    pub fn list_entities(&self, filter: &EntityFilter) -> Result<Vec<EntitySummary>, CoreError> {
        validate_entity_filter(filter)?;
        let effective_limit = filter
            .limit
            .unwrap_or(MAX_SEARCH_RESULTS)
            .clamp(1, MAX_SEARCH_RESULTS);
        let effective_offset = resolve_pagination_offset(filter.cursor.as_deref(), filter.offset)?;
        let (sql_query, parameters) =
            build_list_entities_query(filter, effective_limit, effective_offset);
        let snapshot = ReadSnapshotGuard::begin(&self.connection)?;
        let mut statement = self
            .connection
            .prepare(&sql_query)
            .map_err(wrap_sqlite_error)?;

        let rows = statement
            .query_map(params_from_iter(parameters), map_entity_summary_row)
            .map_err(wrap_sqlite_error)?;
        let mut summaries = collect_rows(rows)?;
        attach_fields_to_summaries(&self.connection, &mut summaries)?;
        snapshot.finish()?;
        Ok(summaries)
    }

    /// Lists or searches indexed entities matching `filter` with deterministic pagination metadata
    /// (`total_count`, `has_more`, `next_offset`, `next_cursor`), using a `LIMIT + 1` probe to
    /// skip `SELECT COUNT(*)` whenever a single-page or non-empty final page proves exact totals.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::InvalidIdentifier`] on malformed pagination cursor,
    /// [`CoreError::InvalidQuery`] on invalid search query bounds or NUL bytes, or
    /// [`CoreError::IndexFailure`] if the `SQLite` query fails.
    pub fn list_entities_page(&self, filter: &EntityFilter) -> Result<EntityPage, CoreError> {
        validate_entity_filter(filter)?;
        let effective_limit = filter
            .limit
            .unwrap_or(MAX_SEARCH_RESULTS)
            .clamp(1, MAX_SEARCH_RESULTS);
        let effective_offset = resolve_pagination_offset(filter.cursor.as_deref(), filter.offset)?;
        let probe_limit = effective_limit.saturating_add(1);
        let (sql_query, parameters) =
            build_list_entities_query(filter, probe_limit, effective_offset);

        let snapshot = ReadSnapshotGuard::begin(&self.connection)?;
        let mut statement = self
            .connection
            .prepare(&sql_query)
            .map_err(wrap_sqlite_error)?;
        let rows = statement
            .query_map(params_from_iter(parameters), map_entity_summary_row)
            .map_err(wrap_sqlite_error)?;
        let mut items = collect_rows(rows)?;
        let has_more_from_probe = items.len() > effective_limit;
        if has_more_from_probe {
            items.truncate(effective_limit);
        }

        let total_count = if !has_more_from_probe && (effective_offset == 0 || !items.is_empty()) {
            effective_offset.saturating_add(items.len())
        } else {
            let (count_sql, count_params) = build_count_entities_query(filter);
            let mut count_statement = self
                .connection
                .prepare(&count_sql)
                .map_err(wrap_sqlite_error)?;
            let total_i64: i64 = count_statement
                .query_row(params_from_iter(count_params), |row| row.get(0))
                .map_err(wrap_sqlite_error)?;
            usize::try_from(total_i64).unwrap_or(0)
        };

        attach_fields_to_summaries(&self.connection, &mut items)?;
        snapshot.finish()?;

        let end_offset = effective_offset.saturating_add(items.len());
        let has_more = has_more_from_probe || end_offset < total_count;
        let next_offset = has_more.then_some(end_offset);
        let next_cursor = next_offset.map(encode_offset_cursor);
        Ok(EntityPage {
            has_more,
            items,
            limit: effective_limit,
            next_cursor,
            next_offset,
            offset: effective_offset,
            total_count,
        })
    }

    /// Lists lightweight `(relative_path, id, directive)` metadata for every indexed `.nom` entity
    /// with no search limit and zero `entity_fields` lookups.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::IndexFailure`] if the `SQLite` query fails.
    pub(crate) fn list_entity_path_metadata(&self) -> Result<Vec<EntityPathMetadata>, CoreError> {
        let mut statement = self
            .connection
            .prepare(
                "SELECT relative_path, id, directive
                 FROM entities
                 ORDER BY relative_path ASC",
            )
            .map_err(wrap_sqlite_error)?;
        let rows = statement
            .query_map([], |row| {
                Ok(EntityPathMetadata {
                    directive: row.get(2)?,
                    id: row.get(1)?,
                    relative_path: row.get(0)?,
                })
            })
            .map_err(wrap_sqlite_error)?;
        collect_rows(rows)
    }

    /// Lists lightweight `(relative_path, id, directive)` metadata strictly for `relative_paths`
    /// using chunked `IN (?, ...)` lookups against the `UNIQUE(relative_path)` B-tree index.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::IndexFailure`] if the `SQLite` query fails.
    pub(crate) fn list_entity_path_metadata_for_paths(
        &self,
        relative_paths: &[&str],
    ) -> Result<Vec<EntityPathMetadata>, CoreError> {
        if relative_paths.is_empty() {
            return Ok(Vec::new());
        }
        let mut output = Vec::with_capacity(relative_paths.len());
        let snapshot = ReadSnapshotGuard::begin(&self.connection)?;
        for chunk in relative_paths.chunks(PATH_METADATA_CHUNK_SIZE) {
            let mut sql = String::with_capacity(96 + chunk.len().saturating_mul(2));
            sql.push_str(
                "SELECT relative_path, id, directive FROM entities WHERE relative_path IN (",
            );
            for index in 0..chunk.len() {
                if index > 0 {
                    sql.push(',');
                }
                sql.push('?');
            }
            sql.push(')');
            let mut statement = self.connection.prepare(&sql).map_err(wrap_sqlite_error)?;
            let rows = statement
                .query_map(params_from_iter(chunk.iter().copied()), |row| {
                    Ok(EntityPathMetadata {
                        directive: row.get(2)?,
                        id: row.get(1)?,
                        relative_path: row.get(0)?,
                    })
                })
                .map_err(wrap_sqlite_error)?;
            for row_result in rows {
                output.push(row_result.map_err(wrap_sqlite_error)?);
            }
        }
        snapshot.finish()?;
        Ok(output)
    }

    /// Lists lightweight `(relative_path, id, directive)` metadata for indexed `.nom` entities
    /// nested under `folder_prefix` using the exact `UNIQUE(relative_path)` B-tree range scan.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::IndexFailure`] if the `SQLite` query fails.
    pub(crate) fn list_entity_path_metadata_in_folder(
        &self,
        folder_prefix: &str,
    ) -> Result<Vec<EntityPathMetadata>, CoreError> {
        let (lower, upper) = folder_prefix_bounds(folder_prefix);
        let mut statement = self
            .connection
            .prepare(
                "SELECT relative_path, id, directive
                 FROM entities
                 WHERE relative_path >= ?1 AND relative_path < ?2
                 ORDER BY relative_path ASC",
            )
            .map_err(wrap_sqlite_error)?;
        let rows = statement
            .query_map(params![lower, upper], |row| {
                Ok(EntityPathMetadata {
                    directive: row.get(2)?,
                    id: row.get(1)?,
                    relative_path: row.get(0)?,
                })
            })
            .map_err(wrap_sqlite_error)?;
        collect_rows(rows)
    }

    /// Plans and validates relative-path updates for all indexed `.nom` files nested under `old_folder`
    /// using an exact B-tree prefix range on `UNIQUE(relative_path)`.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::InvalidRelativeNomPath`] if any rewritten path exceeds bounds,
    /// or [`CoreError::IndexFailure`] when reading indexed paths fails.
    pub fn plan_folder_prefix_rename(
        &self,
        old_folder: &str,
        new_folder: &str,
    ) -> Result<Vec<(String, RelativeNomPath)>, CoreError> {
        let (lower, upper) = folder_prefix_bounds(old_folder);
        let mut statement = self
            .connection
            .prepare(
                "SELECT id, relative_path
                 FROM entities
                 WHERE relative_path >= ?1 AND relative_path < ?2
                 ORDER BY relative_path ASC",
            )
            .map_err(wrap_sqlite_error)?;
        let rows = statement
            .query_map(params![lower, upper], |row| {
                Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
            })
            .map_err(wrap_sqlite_error)?;

        let existing = collect_rows(rows)?;
        let mut planned = Vec::with_capacity(existing.len());
        for (entity_id, relative_path) in existing {
            let Some(rewritten) =
                rewrite_relative_path_prefix(&relative_path, old_folder, new_folder)
            else {
                continue;
            };
            let validated = RelativeNomPath::parse(&rewritten)?;
            planned.push((entity_id, validated));
        }
        Ok(planned)
    }

    /// Atomically reconciles both `.nom` entities and `vault_file_metadata`/`vault_file_tags`
    /// across `source_folder` and `target_folder` inside ONE `SQLite` transaction, preparing `.nom`
    /// rows and image XMP tags in bounded `rayon` parallel batches.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::IndexFailure`] or filesystem errors if reconciliation fails.
    pub(super) fn reconcile_folder_relocation_atomic(
        &mut self,
        input: &FolderRelocationReconcileInput<'_>,
    ) -> Result<usize, CoreError> {
        self.invalidate_caches();
        let transaction = self.connection.transaction().map_err(wrap_sqlite_error)?;

        // Pass 1: purge every entity and media tag row beneath old and new folder prefixes.
        {
            let mut del_entities = transaction
                .prepare("DELETE FROM entities WHERE relative_path >= ?1 AND relative_path < ?2")
                .map_err(wrap_sqlite_error)?;
            let (source_lower, source_upper) = folder_prefix_bounds(input.source_folder);
            del_entities
                .execute(params![&source_lower, &source_upper])
                .map_err(wrap_sqlite_error)?;
            let (target_lower, target_upper) = folder_prefix_bounds(input.target_folder);
            del_entities
                .execute(params![&target_lower, &target_upper])
                .map_err(wrap_sqlite_error)?;

            let mut del_media = transaction
                .prepare(
                    "DELETE FROM vault_file_metadata
                     WHERE relative_path >= ?1 AND relative_path < ?2",
                )
                .map_err(wrap_sqlite_error)?;
            del_media
                .execute(params![&source_lower, &source_upper])
                .map_err(wrap_sqlite_error)?;
            del_media
                .execute(params![&target_lower, &target_upper])
                .map_err(wrap_sqlite_error)?;
        }

        // Pass 2: rayon-prepare and upsert every live contained regular `.nom` under `target_folder`.
        let mut reconciled_count: usize = 0;
        if !input.discovered_nom.is_empty() {
            let mut seen_canonical_paths: BTreeSet<String> = BTreeSet::new();
            let mut seen_entity_ids: HashSet<String> = HashSet::new();
            let mut lookup_path_stmt = transaction
                .prepare("SELECT relative_path FROM entities WHERE id = ?1")
                .map_err(wrap_sqlite_error)?;
            let mut delete_stale_stmt = transaction
                .prepare("DELETE FROM entities WHERE id = ?1 OR relative_path = ?2")
                .map_err(wrap_sqlite_error)?;
            let mut insert_stmts = InsertStatements::prepare(&transaction)?;

            for chunk in input.discovered_nom.chunks(INDEX_BATCH_SIZE) {
                let prepared_chunk: Vec<Result<Option<(PathBuf, PreparedEntityRows)>, CoreError>> =
                    run_bounded_parallel(|| {
                        chunk
                            .par_iter()
                            .map(|entry| {
                                prepare_repaired_nom_entry(
                                    input.canonical_root,
                                    input.vault_root,
                                    input.exclusions,
                                    entry,
                                    input.registry,
                                )
                            })
                            .collect()
                    });
                for result in prepared_chunk {
                    let Some((absolute_path, prepared)) = result? else {
                        continue;
                    };
                    if !seen_canonical_paths.insert(prepared.relative_path.clone()) {
                        continue;
                    }
                    if !seen_entity_ids.insert(prepared.id.clone()) {
                        continue;
                    }
                    let existing_other: Option<String> = lookup_path_stmt
                        .query_row(params![prepared.id], |row| row.get(0))
                        .optional()
                        .map_err(wrap_sqlite_error)?;
                    if let Some(other_raw) = existing_other {
                        if other_raw != prepared.relative_path {
                            if let Ok(other_path) = RelativeNomPath::parse(&other_raw) {
                                if contained_nom_file_has_entity_id(
                                    input.canonical_root,
                                    input.vault_root,
                                    &other_path,
                                    &absolute_path,
                                    &prepared.id,
                                ) {
                                    continue;
                                }
                            }
                        }
                    }
                    delete_stale_stmt
                        .execute(params![prepared.id, prepared.relative_path])
                        .map_err(wrap_sqlite_error)?;
                    insert_stmts.insert_prepared(&prepared)?;
                    reconciled_count = reconciled_count.saturating_add(1);
                }
            }
        }

        // Pass 3: re-extract and upsert discovered media/sidecar tags under `target_folder`.
        insert_extracted_chunks_in_tx(&transaction, input.discovered_images)?;

        transaction.commit().map_err(wrap_sqlite_error)?;
        self.invalidate_caches();
        Ok(reconciled_count)
    }

    /// Rebuilds the disposable `SQLite` cache completely from all non-excluded `.nom` files under
    /// `vault_root` using chunked `rayon` parallel parsing so peak heap usage stays bounded at
    /// `O(INDEX_BATCH_SIZE)`.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when directory scanning or `SQLite` indexing fails.
    pub(crate) fn rebuild_from_vault_directory_with_exclusions(
        &mut self,
        vault_root: &Path,
        registry: &CompiledRegistry,
        exclusions: &PathExclusionSet,
        log_queue: Option<&DeferredLogQueue>,
    ) -> Result<IndexStats, CoreError> {
        self.invalidate_caches();
        rebuild_connection_from_vault_directory(
            &mut self.connection,
            vault_root,
            registry,
            exclusions,
            log_queue,
        )?;
        self.invalidate_caches();
        self.get_stats()
    }

    /// Incrementally synchronizes the disposable `SQLite` cache against `vault_root` on vault open.
    ///
    /// Performs a full chunked parallel rebuild when the database is freshly created/migrated or
    /// active rulesets changed since the last sync; otherwise parses and upserts only added or
    /// modified `.nom` files in bounded parallel batches and deletes removed paths.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when directory scanning or `SQLite` synchronization fails.
    #[cfg(test)]
    pub fn sync_from_vault_directory(
        &mut self,
        vault_root: &Path,
        registry: &CompiledRegistry,
    ) -> Result<IndexStats, CoreError> {
        self.sync_from_vault_directory_with_exclusions(
            vault_root,
            registry,
            &PathExclusionSet::empty(),
            None,
        )
    }

    /// Incrementally synchronizes the disposable `SQLite` cache against `vault_root` honoring
    /// active vault-level path `exclusions`.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when directory scanning or `SQLite` synchronization fails.
    pub(crate) fn sync_from_vault_directory_with_exclusions(
        &mut self,
        vault_root: &Path,
        registry: &CompiledRegistry,
        exclusions: &PathExclusionSet,
        log_queue: Option<&DeferredLogQueue>,
    ) -> Result<IndexStats, CoreError> {
        let (stats, _) = self.sync_from_vault_directory_reporting_changes(
            vault_root, registry, exclusions, log_queue,
        )?;
        Ok(stats)
    }

    /// Runs `PRAGMA quick_check(1)` concurrently with vault directory discovery, then incrementally
    /// synchronizes `SQLite` without running post-sync aggregate count queries.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when `SQLite` integrity fails, directory scanning fails, or
    /// incremental synchronization fails.
    pub(crate) fn check_integrity_and_sync_from_vault_directory_only(
        &mut self,
        vault_root: &Path,
        registry: &CompiledRegistry,
        exclusions: &PathExclusionSet,
        log_queue: Option<&DeferredLogQueue>,
    ) -> Result<bool, CoreError> {
        let (integrity_result, discovered_result) = thread::scope(|scope| {
            let discover_handle =
                scope.spawn(move || discover_vault_entries(vault_root, exclusions));
            let integrity = self.check_integrity();
            let discovered = match discover_handle.join() {
                Ok(result) => result,
                Err(_) => discover_vault_entries(vault_root, exclusions),
            };
            (integrity, discovered)
        });
        integrity_result?;
        let discovered = discovered_result?;
        let changed = match sync_connection_with_discovered(
            &mut self.connection,
            vault_root,
            registry,
            exclusions,
            log_queue,
            discovered,
        ) {
            Ok(changed) => changed,
            Err(error) => {
                self.invalidate_caches();
                return Err(error);
            }
        };
        if changed {
            self.invalidate_caches();
        }
        Ok(changed)
    }

    /// Incrementally synchronizes the disposable `SQLite` cache against `vault_root` without
    /// running post-sync aggregate count queries (returns `true` when any row changed).
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when directory scanning or `SQLite` synchronization fails.
    pub(crate) fn sync_from_vault_directory_only(
        &mut self,
        vault_root: &Path,
        registry: &CompiledRegistry,
        exclusions: &PathExclusionSet,
        log_queue: Option<&DeferredLogQueue>,
    ) -> Result<bool, CoreError> {
        let changed = match sync_connection_from_vault_directory(
            &mut self.connection,
            vault_root,
            registry,
            exclusions,
            log_queue,
        ) {
            Ok(changed) => changed,
            Err(error) => {
                self.invalidate_caches();
                return Err(error);
            }
        };
        if changed {
            self.invalidate_caches();
        }
        Ok(changed)
    }

    /// Releases unused `SQLite` page cache allocations on this connection without checkpointing.
    pub(crate) fn shrink_memory(&self) {
        let _ = self.connection.execute_batch("PRAGMA shrink_memory;");
    }

    /// Incrementally synchronizes the disposable `SQLite` cache against `vault_root` honoring
    /// active vault-level path `exclusions`, returning `(stats, changed)`.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when directory scanning or `SQLite` synchronization fails.
    pub(crate) fn sync_from_vault_directory_reporting_changes(
        &mut self,
        vault_root: &Path,
        registry: &CompiledRegistry,
        exclusions: &PathExclusionSet,
        log_queue: Option<&DeferredLogQueue>,
    ) -> Result<(IndexStats, bool), CoreError> {
        let changed =
            self.sync_from_vault_directory_only(vault_root, registry, exclusions, log_queue)?;
        Ok((self.get_stats()?, changed))
    }

    /// Releases unused `SQLite` page cache memory and attempts a non-blocking WAL truncate checkpoint.
    ///
    /// Temporarily sets `busy_timeout = 0` so an active external or pooled reader pinning a WAL
    /// snapshot never stalls the writer mutex, always restoring `busy_timeout = 5000` afterward.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::IndexFailure`] when `SQLite` fails to run memory trim pragmas.
    pub(crate) fn trim_memory(&mut self) -> Result<(), CoreError> {
        self.connection
            .busy_timeout(Duration::ZERO)
            .map_err(wrap_sqlite_error)?;
        let checkpoint_result = self
            .connection
            .execute_batch("PRAGMA wal_checkpoint(TRUNCATE);");
        let restore_result = self
            .connection
            .busy_timeout(Duration::from_millis(INDEX_BUSY_TIMEOUT_MS));
        restore_result.map_err(wrap_sqlite_error)?;
        if let Err(error) = checkpoint_result {
            if !matches!(
                error.sqlite_error_code(),
                Some(ErrorCode::DatabaseBusy | ErrorCode::DatabaseLocked)
            ) {
                return Err(wrap_sqlite_error(error));
            }
        }
        self.connection
            .execute_batch("PRAGMA shrink_memory;")
            .map_err(wrap_sqlite_error)
    }

    /// Inserts or replaces a single entity, its fields, block tree, and extracted links atomically.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::IndexFailure`] if `SQLite` fails to update the rows.
    pub(crate) fn upsert_entity(
        &mut self,
        relative_path: &RelativeNomPath,
        file: &FileNode,
        registry: &CompiledRegistry,
        stat: FileStatSignature,
        revision: &str,
    ) -> Result<(), CoreError> {
        self.upsert_entity_with_validation(relative_path, file, registry, stat, revision, None)
    }

    /// Inserts or replaces a single entity atomically, optionally reusing a precomputed Layer 2
    /// [`ValidationReport`] and evicting an additional replaced entity ID inside one transaction.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::IndexFailure`] if `SQLite` fails to update the rows.
    pub(super) fn upsert_entity_with_options(
        &mut self,
        relative_path: &RelativeNomPath,
        file: &FileNode,
        registry: &CompiledRegistry,
        stat: FileStatSignature,
        revision: &str,
        options: EntityUpsertOptions<'_>,
    ) -> Result<(), CoreError> {
        let prepared = prepare_entity_rows_with_validation(
            relative_path,
            file,
            registry,
            stat,
            revision,
            options.validation,
        );
        self.upsert_prepared_entity_inner(&prepared, options.replaced_entity_id)
    }

    /// Inserts or replaces one pre-extracted [`PreparedEntityRows`] bundle atomically without
    /// requiring the caller to retain the parsed [`FileNode`] AST.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::IndexFailure`] if `SQLite` fails to update the rows.
    pub(crate) fn upsert_prepared_entity(
        &mut self,
        prepared: &PreparedEntityRows,
    ) -> Result<(), CoreError> {
        self.upsert_prepared_entity_inner(prepared, None)
    }

    /// Shared single-entity atomic upsert helper invalidating cached aggregates.
    ///
    /// Uses direct primary-key and `UNIQUE(relative_path)` lookups (avoiding multi-way `OR` scans),
    /// updates existing entities in place while skipping unchanged `FTS5` rewrites, and performs
    /// incremental `blocks`/`block_fields` diffing for large entities (`>= 128` blocks).
    fn upsert_prepared_entity_inner(
        &mut self,
        prepared: &PreparedEntityRows,
        replaced_entity_id: Option<&str>,
    ) -> Result<(), CoreError> {
        self.invalidate_caches();
        let transaction = self.connection.transaction().map_err(wrap_sqlite_error)?;

        let existing_by_id: Option<(i64, String)> = {
            let mut lookup = transaction
                .prepare("SELECT rowid, relative_path FROM entities WHERE id = ?1")
                .map_err(wrap_sqlite_error)?;
            lookup
                .query_row(params![prepared.id], |row| Ok((row.get(0)?, row.get(1)?)))
                .optional()
                .map_err(wrap_sqlite_error)?
        };
        let same_id_same_path = existing_by_id
            .as_ref()
            .is_some_and(|(_, existing_path)| existing_path == &prepared.relative_path);
        let conflicting_path_id: Option<String> = if same_id_same_path {
            None
        } else {
            let mut lookup = transaction
                .prepare("SELECT id FROM entities WHERE relative_path = ?1")
                .map_err(wrap_sqlite_error)?;
            lookup
                .query_row(params![prepared.relative_path], |row| row.get(0))
                .optional()
                .map_err(wrap_sqlite_error)?
        };

        delete_conflicting_other_entities_in_tx(
            &transaction,
            &prepared.id,
            conflicting_path_id.as_deref(),
            replaced_entity_id,
        )?;

        if let Some((existing_rowid, _)) = existing_by_id {
            update_existing_entity_in_place_in_tx(&transaction, existing_rowid, prepared)?;
        } else {
            let mut statements = InsertStatements::prepare(&transaction)?;
            statements.insert_prepared(prepared)?;
        }

        transaction.commit().map_err(wrap_sqlite_error)?;
        self.invalidate_caches();
        Ok(())
    }

    /// Inserts or replaces a single entity atomically, reusing an already-computed Layer 2
    /// [`ValidationReport`] when supplied by the mutation pipeline.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::IndexFailure`] if `SQLite` fails to update the rows.
    pub(crate) fn upsert_entity_with_validation(
        &mut self,
        relative_path: &RelativeNomPath,
        file: &FileNode,
        registry: &CompiledRegistry,
        stat: FileStatSignature,
        revision: &str,
        validation: Option<&ValidationReport>,
    ) -> Result<(), CoreError> {
        self.upsert_entity_with_options(
            relative_path,
            file,
            registry,
            stat,
            revision,
            EntityUpsertOptions {
                replaced_entity_id: None,
                validation,
            },
        )
    }

    /// Finalizes the database into `DELETE` journal mode before closing so the `.sqlite3` file
    /// can be atomically renamed onto the live index path.
    ///
    /// For ephemeral staging bulk databases (`open_staging_bulk`), restores `locking_mode = NORMAL`,
    /// `synchronous = NORMAL`, and `journal_mode = DELETE`, closes the connection, and `sync_all`s
    /// the regular staging file. For live WAL databases, checkpoints WAL frames first.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::IndexFailure`] or [`CoreError::Io`] when finalizing or syncing fails.
    pub(crate) fn finalize_for_rename(self) -> Result<(), CoreError> {
        if self.is_staging_bulk {
            self.connection
                .execute_batch("PRAGMA locking_mode = NORMAL; PRAGMA synchronous = NORMAL;")
                .map_err(wrap_sqlite_error)?;
            let journal_mode: String = self
                .connection
                .query_row("PRAGMA journal_mode = DELETE", [], |row| row.get(0))
                .map_err(wrap_sqlite_error)?;
            if !journal_mode.eq_ignore_ascii_case("delete") {
                return Err(CoreError::IndexFailure(Box::new(IoError::other(
                    "SQLite staging index failed to switch to DELETE journal mode before rename.",
                ))));
            }
            // Trigger one lightweight read so SQLite releases the exclusive file lock before close.
            let _: i64 = self
                .connection
                .query_row("PRAGMA user_version", [], |row| row.get(0))
                .map_err(wrap_sqlite_error)?;
            drop(self.connection);
            if let Some(path) = self.staging_file_path {
                let metadata = fs::symlink_metadata(&path)?;
                if is_symlink_or_reparse_point(&metadata) || !metadata.file_type().is_file() {
                    return Err(CoreError::Io(IoError::new(
                        ErrorKind::InvalidInput,
                        "Staging SQLite index path must remain a regular non-symlink file.",
                    )));
                }
                let file = OpenOptions::new().write(true).open(&path)?;
                file.sync_all()?;
            }
            return Ok(());
        }

        let (busy, log_frames, checkpointed_frames): (i64, i64, i64) = self
            .connection
            .query_row("PRAGMA wal_checkpoint(TRUNCATE)", [], |row| {
                Ok((row.get(0)?, row.get(1)?, row.get(2)?))
            })
            .map_err(wrap_sqlite_error)?;
        if busy != 0 || (log_frames >= 0 && checkpointed_frames != log_frames) {
            return Err(CoreError::IndexFailure(Box::new(IoError::other(
                "SQLite WAL checkpoint was blocked before index rename.",
            ))));
        }
        let journal_mode: String = self
            .connection
            .query_row("PRAGMA journal_mode = DELETE", [], |row| row.get(0))
            .map_err(wrap_sqlite_error)?;
        if !journal_mode.eq_ignore_ascii_case("delete") {
            return Err(CoreError::IndexFailure(Box::new(IoError::other(
                "SQLite failed to switch out of WAL journal mode before index rename.",
            ))));
        }
        drop(self.connection);
        Ok(())
    }

    /// Borrows the raw `SQLite` connection in unit tests for `EXPLAIN QUERY PLAN` and parity checks.
    #[cfg(test)]
    pub(super) const fn connection_for_test(&self) -> &Connection {
        &self.connection
    }

    /// Deletes one vault image's metadata and cascading tag rows from `SQLite`.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::IndexFailure`] if the `SQLite` delete fails.
    pub(crate) fn delete_vault_file_tags(&mut self, relative_path: &str) -> Result<(), CoreError> {
        delete_vault_file_tags_on_connection(&mut self.connection, relative_path)
    }

    /// Deletes all indexed vault image metadata rows strictly beneath `folder_prefix`.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::IndexFailure`] if the `SQLite` delete fails.
    pub(crate) fn delete_vault_file_tags_under_folder(
        &mut self,
        folder_prefix: &str,
    ) -> Result<(), CoreError> {
        delete_vault_file_tags_under_folder_on_connection(&mut self.connection, folder_prefix)
    }

    /// Resolves indexed image paths whose `sidecar_path` equals `sidecar_rel`.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::IndexFailure`] if the `SQLite` lookup fails.
    pub(crate) fn find_image_paths_referencing_sidecar(
        &self,
        sidecar_rel: &str,
    ) -> Result<Vec<String>, CoreError> {
        find_image_paths_referencing_sidecar(&self.connection, sidecar_rel)
    }

    /// Queries indexed hierarchical image tags for one vault-relative image path.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::InvalidRelativeVaultPath`] or [`CoreError::IndexFailure`].
    pub(crate) fn get_vault_file_tags(
        &self,
        relative_path: &str,
    ) -> Result<Option<VaultFileTagDetail>, CoreError> {
        let validated = validate_lookup_relative_path(relative_path)?;
        query_vault_file_tags_by_path(&self.connection, &validated)
    }

    /// Lists indexed image tag summaries and rolled-up hierarchical counts matching `filter`.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::InvalidRelativeFolderPath`], [`CoreError::InvalidQuery`], or
    /// [`CoreError::IndexFailure`].
    pub(crate) fn list_vault_file_tags(
        &self,
        filter: &VaultFileTagFilter,
        index_status: IndexHealthStatus,
    ) -> Result<VaultFileTagsListing, CoreError> {
        query_vault_file_tags_listing(&self.connection, filter, index_status)
    }

    /// Rewrites indexed image metadata paths beneath `old_folder` to `new_folder`.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::IndexFailure`] if the `SQLite` update fails.
    pub(crate) fn rename_vault_file_tags_folder(
        &mut self,
        old_folder: &str,
        new_folder: &str,
    ) -> Result<(), CoreError> {
        rename_vault_file_tags_folder_on_connection(&mut self.connection, old_folder, new_folder)
    }

    /// Upserts one image's metadata and hierarchical tags atomically into `SQLite`.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::IndexFailure`] if the `SQLite` upsert fails.
    pub(crate) fn upsert_vault_file_tags(
        &mut self,
        prepared: &PreparedVaultFileTags,
    ) -> Result<(), CoreError> {
        upsert_vault_file_tags_on_connection(&mut self.connection, prepared)
    }

    /// Computes fresh uncached [`IndexStats`] directly from `SQLite` in unit tests.
    #[cfg(test)]
    fn query_stats_uncached_for_test(&self) -> Result<IndexStats, CoreError> {
        let snapshot = ReadSnapshotGuard::begin(&self.connection)?;
        let stats = self.query_stats_in_snapshot()?;
        snapshot.finish()?;
        Ok(stats)
    }

    /// Configures a shorter SQLite busy timeout in unit tests exercising blocked WAL checkpoints.
    #[cfg(test)]
    pub(crate) fn set_busy_timeout_for_test(&self, timeout: Duration) {
        self.connection
            .busy_timeout(timeout)
            .expect("configure test SQLite busy timeout");
    }
}

/// Borrows a UTF-8 text column directly from a `SQLite` row without heap allocation.
fn borrow_store_row_str<'a>(
    row: &'a Row<'_>,
    column_index: usize,
) -> Result<&'a str, rusqlite::Error> {
    row.get_ref(column_index)?.as_str().map_err(|error| {
        rusqlite::Error::FromSqlConversionFailure(column_index, SqlType::Text, Box::new(error))
    })
}

/// Compares a `SQLite` [`ValueRef`] against an expected `&str` without allocating.
fn value_ref_eq_str(value: ValueRef<'_>, expected: &str) -> bool {
    matches!(value, ValueRef::Text(bytes) if bytes == expected.as_bytes())
}

/// Compares a nullable `SQLite` [`ValueRef`] against an optional `&str` without allocating.
fn value_ref_eq_opt_str(value: ValueRef<'_>, expected: Option<&str>) -> bool {
    match (value, expected) {
        (ValueRef::Null, None) => true,
        (ValueRef::Text(bytes), Some(text)) => bytes == text.as_bytes(),
        _ => false,
    }
}

/// Compares a nullable `SQLite` [`ValueRef`] against an optional `i64`.
const fn value_ref_eq_opt_i64(value: ValueRef<'_>, expected: Option<i64>) -> bool {
    match (value, expected) {
        (ValueRef::Null, None) => true,
        (ValueRef::Integer(actual), Some(target)) => actual == target,
        _ => false,
    }
}

/// Compares a `SQLite` [`ValueRef`] against a [`SqlValue`] bit-identically without allocating.
fn value_ref_exact_eq_sql_value(value: ValueRef<'_>, expected: &SqlValue) -> bool {
    match (value, expected) {
        (ValueRef::Null, SqlValue::Null) => true,
        (ValueRef::Integer(left_int), SqlValue::Integer(right_int)) => left_int == *right_int,
        (ValueRef::Real(left_real), SqlValue::Real(right_real)) => {
            left_real.to_bits() == right_real.to_bits()
        }
        (ValueRef::Text(left_text), SqlValue::Text(right_text)) => {
            left_text == right_text.as_bytes()
        }
        (ValueRef::Blob(left_blob), SqlValue::Blob(right_blob)) => {
            left_blob == right_blob.as_slice()
        }
        _ => false,
    }
}

/// Returns true when a streamed `blocks` row matches `fresh` without cloning any strings.
fn streamed_block_row_matches(
    row: &Row<'_>,
    fresh: &PreparedBlockRow,
) -> Result<bool, rusqlite::Error> {
    Ok(
        value_ref_eq_opt_str(row.get_ref(1)?, fresh.parent_path.as_deref())
            && value_ref_eq_str(row.get_ref(2)?, &fresh.block_id)
            && value_ref_eq_str(row.get_ref(3)?, &fresh.directive)
            && matches!(row.get_ref(4)?, ValueRef::Integer(pos) if pos == fresh.position)
            && value_ref_eq_opt_str(row.get_ref(5)?, fresh.modified.as_deref())
            && value_ref_eq_str(row.get_ref(6)?, &fresh.plain_text),
    )
}

/// Returns true when a streamed `block_fields` row matches `fresh` without cloning any strings.
fn streamed_block_field_row_matches(
    row: &Row<'_>,
    block_directive: &str,
    fresh: &PreparedBlockFieldRow,
) -> Result<bool, rusqlite::Error> {
    Ok(value_ref_eq_str(row.get_ref(1)?, block_directive)
        && matches!(row.get_ref(2)?, ValueRef::Integer(idx) if idx == fresh.field_index)
        && value_ref_eq_str(row.get_ref(3)?, &fresh.field_name)
        && matches!(row.get_ref(4)?, ValueRef::Integer(idx) if idx == fresh.argument_index)
        && value_ref_eq_str(row.get_ref(5)?, fresh.token_kind)
        && value_ref_eq_str(row.get_ref(6)?, &fresh.value_raw)
        && value_ref_eq_str(row.get_ref(7)?, fresh.value_plain_str())
        && value_ref_exact_eq_sql_value(row.get_ref(8)?, &fresh.value_num)
        && value_ref_eq_opt_i64(row.get_ref(9)?, fresh.value_bool))
}

/// Removes any distinct entity ID occupying `relative_path` or flagged as `replaced_entity_id`.
fn delete_conflicting_other_entities_in_tx(
    transaction: &Transaction<'_>,
    keep_entity_id: &str,
    conflicting_path_id: Option<&str>,
    replaced_entity_id: Option<&str>,
) -> Result<(), CoreError> {
    let delete_path_conflict = conflicting_path_id.filter(|id| *id != keep_entity_id);
    let delete_replaced =
        replaced_entity_id.filter(|id| *id != keep_entity_id && delete_path_conflict != Some(*id));
    if delete_path_conflict.is_none() && delete_replaced.is_none() {
        return Ok(());
    }
    let mut delete_stmt = transaction
        .prepare("DELETE FROM entities WHERE id = ?1")
        .map_err(wrap_sqlite_error)?;
    if let Some(other_id) = delete_path_conflict {
        delete_stmt
            .execute(params![other_id])
            .map_err(wrap_sqlite_error)?;
    }
    if let Some(replaced_id) = delete_replaced {
        delete_stmt
            .execute(params![replaced_id])
            .map_err(wrap_sqlite_error)?;
    }
    Ok(())
}

/// Synchronizes `blocks` and `block_fields` for a large existing entity by streaming stored
/// `SQLite` rows directly against borrowed [`PreparedEntityRows`] without cloning existing rows,
/// so unchanged blocks incur zero allocations and zero secondary-index writes.
fn sync_blocks_and_fields_diff_in_tx(
    transaction: &Transaction<'_>,
    statements: &mut InsertStatements<'_>,
    prepared: &PreparedEntityRows,
) -> Result<(), CoreError> {
    let block_count = prepared.blocks.len();
    let mut fresh_index_by_path: HashMap<&str, usize> = HashMap::with_capacity(block_count);
    for (index, block) in prepared.blocks.iter().enumerate() {
        fresh_index_by_path.insert(block.block_path.as_str(), index);
    }

    let mut block_exists = vec![false; block_count];
    let mut block_matched = vec![false; block_count];
    let mut stale_block_paths: Vec<String> = Vec::new();
    {
        let mut select_blocks = transaction
            .prepare(
                "SELECT block_path, parent_path, block_id, directive, position, modified, plain_text
                 FROM blocks
                 WHERE entity_id = ?1",
            )
            .map_err(wrap_sqlite_error)?;
        let mut rows = select_blocks
            .query(params![prepared.id])
            .map_err(wrap_sqlite_error)?;
        while let Some(row) = rows.next().map_err(wrap_sqlite_error)? {
            let block_path = borrow_store_row_str(row, 0).map_err(wrap_sqlite_error)?;
            if let Some(&index) = fresh_index_by_path.get(block_path) {
                block_exists[index] = true;
                block_matched[index] = streamed_block_row_matches(row, &prepared.blocks[index])
                    .map_err(wrap_sqlite_error)?;
            } else {
                stale_block_paths.push(block_path.to_owned());
            }
        }
    }

    let mut update_block_stmt = None;
    for (index, fresh) in prepared.blocks.iter().enumerate() {
        if !block_exists[index] {
            statements.insert_single_block(&prepared.id, fresh)?;
        } else if !block_matched[index] {
            let stmt = match update_block_stmt.as_mut() {
                Some(existing) => existing,
                None => update_block_stmt.insert(
                    transaction
                        .prepare(
                            "UPDATE blocks
                             SET parent_path = ?3, block_id = ?4, directive = ?5, position = ?6,
                                 modified = ?7, plain_text = ?8
                             WHERE entity_id = ?1 AND block_path = ?2",
                        )
                        .map_err(wrap_sqlite_error)?,
                ),
            };
            stmt.execute(params![
                prepared.id,
                fresh.block_path,
                fresh.parent_path,
                fresh.block_id,
                fresh.directive,
                fresh.position,
                fresh.modified,
                fresh.plain_text
            ])
            .map_err(wrap_sqlite_error)?;
        }
    }
    drop(update_block_stmt);

    if !stale_block_paths.is_empty() {
        let mut delete_block = transaction
            .prepare("DELETE FROM blocks WHERE entity_id = ?1 AND block_path = ?2")
            .map_err(wrap_sqlite_error)?;
        for removed_path in &stale_block_paths {
            delete_block
                .execute(params![prepared.id, removed_path])
                .map_err(wrap_sqlite_error)?;
        }
    }

    let is_monotonic = prepared
        .block_fields
        .windows(2)
        .all(|pair| pair[0].block_index <= pair[1].block_index);
    if !is_monotonic {
        let mut delete_all_fields = transaction
            .prepare("DELETE FROM block_fields WHERE entity_id = ?1")
            .map_err(wrap_sqlite_error)?;
        delete_all_fields
            .execute(params![prepared.id])
            .map_err(wrap_sqlite_error)?;
        statements.insert_block_fields(&prepared.id, &prepared.blocks, &prepared.block_fields)?;
        return Ok(());
    }

    let mut field_ranges: Vec<(usize, usize)> = Vec::with_capacity(block_count);
    let mut field_cursor: usize = 0;
    let total_fields = prepared.block_fields.len();
    for block_index in 0..block_count {
        while field_cursor < total_fields
            && prepared.block_fields[field_cursor].block_index < block_index
        {
            field_cursor += 1;
        }
        let start = field_cursor;
        while field_cursor < total_fields
            && prepared.block_fields[field_cursor].block_index == block_index
        {
            field_cursor += 1;
        }
        field_ranges.push((start, field_cursor));
    }

    let mut field_seen_counts: Vec<usize> = vec![0; block_count];
    let mut field_seen_in_db = vec![false; block_count];
    let mut field_mismatch = vec![false; block_count];
    let mut stale_field_paths: Vec<String> = Vec::new();
    {
        let mut select_fields = transaction
            .prepare(
                "SELECT block_path, block_directive, field_index, field_name, arg_index,
                        token_kind, value_raw, value_plain, value_num, value_bool
                 FROM block_fields
                 WHERE entity_id = ?1
                 ORDER BY block_path ASC, field_index ASC, arg_index ASC",
            )
            .map_err(wrap_sqlite_error)?;
        let mut rows = select_fields
            .query(params![prepared.id])
            .map_err(wrap_sqlite_error)?;
        while let Some(row) = rows.next().map_err(wrap_sqlite_error)? {
            let block_path = borrow_store_row_str(row, 0).map_err(wrap_sqlite_error)?;
            let Some(&index) = fresh_index_by_path.get(block_path) else {
                if stale_field_paths.last().map(String::as_str) != Some(block_path) {
                    stale_field_paths.push(block_path.to_owned());
                }
                continue;
            };
            field_seen_in_db[index] = true;
            if field_mismatch[index] {
                continue;
            }
            let (start, end) = field_ranges[index];
            let offset = field_seen_counts[index];
            if start.saturating_add(offset) >= end {
                field_mismatch[index] = true;
                continue;
            }
            let fresh_row = &prepared.block_fields[start + offset];
            let matched =
                streamed_block_field_row_matches(row, &prepared.blocks[index].directive, fresh_row)
                    .map_err(wrap_sqlite_error)?;
            if matched {
                field_seen_counts[index] = offset.saturating_add(1);
            } else {
                field_mismatch[index] = true;
            }
        }
    }

    let mut delete_block_fields_stmt = None;
    for (index, block) in prepared.blocks.iter().enumerate() {
        let (start, end) = field_ranges[index];
        let expected_len = end.saturating_sub(start);
        if !field_mismatch[index] && field_seen_counts[index] == expected_len {
            continue;
        }
        if field_seen_in_db[index] {
            let stmt = match delete_block_fields_stmt.as_mut() {
                Some(existing) => existing,
                None => delete_block_fields_stmt.insert(
                    transaction
                        .prepare(
                            "DELETE FROM block_fields WHERE entity_id = ?1 AND block_path = ?2",
                        )
                        .map_err(wrap_sqlite_error)?,
                ),
            };
            stmt.execute(params![prepared.id, block.block_path])
                .map_err(wrap_sqlite_error)?;
        }
        for row in &prepared.block_fields[start..end] {
            statements.insert_single_block_field(
                &prepared.id,
                &block.block_path,
                &block.directive,
                row,
            )?;
        }
    }

    for removed_path in &stale_field_paths {
        let stmt = match delete_block_fields_stmt.as_mut() {
            Some(existing) => existing,
            None => delete_block_fields_stmt.insert(
                transaction
                    .prepare("DELETE FROM block_fields WHERE entity_id = ?1 AND block_path = ?2")
                    .map_err(wrap_sqlite_error)?,
            ),
        };
        stmt.execute(params![prepared.id, removed_path])
            .map_err(wrap_sqlite_error)?;
    }
    Ok(())
}

/// Updates an existing entity in place while preserving its `rowid`, skipping unchanged `FTS5`
/// writes, and diffing `blocks`/`block_fields` for large documents (`>= 128` blocks).
fn update_existing_entity_in_place_in_tx(
    transaction: &Transaction<'_>,
    existing_rowid: i64,
    prepared: &PreparedEntityRows,
) -> Result<(), CoreError> {
    {
        let mut update_entity = transaction
            .prepare(
                "UPDATE entities
                 SET relative_path = ?2, relative_path_lower = ?3, directive = ?4,
                     title_plain = ?5, modified = ?6, block_count = ?7, file_mtime_ns = ?8,
                     file_size_bytes = ?9, revision = ?10, validation_status = ?11,
                     validation_error_count = ?12, validation_warning_count = ?13,
                     has_validation_errors = ?14, has_missing_required_fields = ?15
                 WHERE id = ?1",
            )
            .map_err(wrap_sqlite_error)?;
        update_entity
            .execute(params![
                prepared.id,
                prepared.relative_path,
                prepared.relative_path_lower,
                prepared.directive,
                prepared.title_plain,
                prepared.modified,
                prepared.block_count,
                prepared.stat.mtime_ns,
                prepared.stat.size_bytes,
                prepared.revision,
                prepared.validation_status,
                prepared.validation_error_count,
                prepared.validation_warning_count,
                i64::from(prepared.has_validation_errors),
                i64::from(prepared.has_missing_required_fields)
            ])
            .map_err(wrap_sqlite_error)?;
    }

    update_entity_fts_if_changed_in_tx(transaction, existing_rowid, prepared)?;

    {
        let mut del_diagnostics = transaction
            .prepare("DELETE FROM entity_diagnostics WHERE entity_id = ?1")
            .map_err(wrap_sqlite_error)?;
        del_diagnostics
            .execute(params![prepared.id])
            .map_err(wrap_sqlite_error)?;
        let mut del_links = transaction
            .prepare("DELETE FROM links WHERE source_entity_id = ?1")
            .map_err(wrap_sqlite_error)?;
        del_links
            .execute(params![prepared.id])
            .map_err(wrap_sqlite_error)?;
        let mut del_entity_fields = transaction
            .prepare("DELETE FROM entity_fields WHERE entity_id = ?1")
            .map_err(wrap_sqlite_error)?;
        del_entity_fields
            .execute(params![prepared.id])
            .map_err(wrap_sqlite_error)?;
    }

    let mut statements = InsertStatements::prepare(transaction)?;
    statements.insert_entity_fields(&prepared.id, &prepared.entity_fields)?;
    statements.insert_links(&prepared.id, &prepared.links)?;
    statements.insert_diagnostics(&prepared.id, &prepared.diagnostics)?;

    if prepared.blocks.len() < LARGE_ENTITY_BLOCK_DIFF_THRESHOLD {
        {
            let mut del_block_fields = transaction
                .prepare("DELETE FROM block_fields WHERE entity_id = ?1")
                .map_err(wrap_sqlite_error)?;
            del_block_fields
                .execute(params![prepared.id])
                .map_err(wrap_sqlite_error)?;
            let mut del_blocks = transaction
                .prepare("DELETE FROM blocks WHERE entity_id = ?1")
                .map_err(wrap_sqlite_error)?;
            del_blocks
                .execute(params![prepared.id])
                .map_err(wrap_sqlite_error)?;
        }
        statements.insert_blocks(&prepared.id, &prepared.blocks)?;
        statements.insert_block_fields(&prepared.id, &prepared.blocks, &prepared.block_fields)?;
    } else {
        sync_blocks_and_fields_diff_in_tx(transaction, &mut statements, prepared)?;
    }
    Ok(())
}

/// Replaces the `entity_search_fts` row for `entity_rowid` only when indexed text columns changed.
fn update_entity_fts_if_changed_in_tx(
    transaction: &Transaction<'_>,
    entity_rowid: i64,
    prepared: &PreparedEntityRows,
) -> Result<(), CoreError> {
    let title_lower = lowercase_ascii_fast(&prepared.title_plain);
    let directive_lower = lowercase_ascii_fast(&prepared.directive);
    let existing_fts: Option<(String, String, String, String)> = {
        let mut select_fts = transaction
            .prepare(
                "SELECT title_plain, relative_path, directive, body_text
                 FROM entity_search_fts
                 WHERE rowid = ?1",
            )
            .map_err(wrap_sqlite_error)?;
        select_fts
            .query_row(params![entity_rowid], |row| {
                Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?))
            })
            .optional()
            .map_err(wrap_sqlite_error)?
    };
    if let Some((cur_title, cur_rel, cur_dir, cur_body)) = existing_fts {
        if cur_title == title_lower.as_ref()
            && cur_rel == prepared.relative_path_lower
            && cur_dir == directive_lower.as_ref()
            && cur_body == prepared.fts_body_lower
        {
            return Ok(());
        }
        let mut delete_fts = transaction
            .prepare("DELETE FROM entity_search_fts WHERE rowid = ?1")
            .map_err(wrap_sqlite_error)?;
        delete_fts
            .execute(params![entity_rowid])
            .map_err(wrap_sqlite_error)?;
    }
    let mut insert_fts = transaction
        .prepare(
            "INSERT INTO entity_search_fts
                (rowid, title_plain, relative_path, directive, body_text)
             VALUES (?1, ?2, ?3, ?4, ?5)",
        )
        .map_err(wrap_sqlite_error)?;
    insert_fts
        .execute(params![
            entity_rowid,
            title_lower.as_ref(),
            prepared.relative_path_lower,
            directive_lower.as_ref(),
            prepared.fts_body_lower
        ])
        .map_err(wrap_sqlite_error)?;
    Ok(())
}

/// Locks a cache mutex, recovering cleanly if a previous thread panicked.
fn lock_unpoisoned<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    match mutex.lock() {
        Ok(guard) => guard,
        Err(poisoned) => poisoned.into_inner(),
    }
}

/// Returns true when `error` indicates a structural or unrecoverable `SQLite` database failure
/// (corruption, non-database header, read-only/unopenable database, disk full, or system I/O error)
/// that warrants transitioning to [`IndexHealthStatus::Degraded`] and escalating to a full rebuild.
#[must_use]
pub(crate) fn is_structural_sqlite_error(error: &CoreError) -> bool {
    match error {
        CoreError::IndexDegraded => true,
        CoreError::IndexFailure(source) => {
            if let Some(sqlite_error) = source.downcast_ref::<rusqlite::Error>() {
                return matches!(
                    sqlite_error.sqlite_error_code(),
                    Some(
                        ErrorCode::CannotOpen
                            | ErrorCode::DatabaseCorrupt
                            | ErrorCode::DiskFull
                            | ErrorCode::FileLockingProtocolFailed
                            | ErrorCode::NotADatabase
                            | ErrorCode::ReadOnly
                            | ErrorCode::SchemaChanged
                            | ErrorCode::SystemIoFailure
                    )
                );
            }
            false
        }
        _ => false,
    }
}

/// Validates that `database_path`, its parent directory, and its `-wal`/`-shm`/`-journal` sidecars
/// are non-symlinked, non-reparse regular files (or absent when permitted) before invoking `SQLite`.
pub(super) fn validate_sqlite_database_paths(
    database_path: &Path,
    allow_create_parent: bool,
    require_existing_db: bool,
) -> Result<(), CoreError> {
    let parent_directory = database_path.parent().ok_or_else(|| {
        CoreError::Io(IoError::new(
            ErrorKind::InvalidInput,
            "SQLite index path must have a parent directory.",
        ))
    })?;
    ensure_safe_internal_metadata_dir(parent_directory, allow_create_parent)?;
    if !allow_create_parent {
        let parent_metadata = fs::symlink_metadata(parent_directory)?;
        if is_symlink_or_reparse_point(&parent_metadata) || !parent_metadata.file_type().is_dir() {
            return Err(CoreError::Io(IoError::new(
                ErrorKind::InvalidInput,
                "SQLite index parent directory must be a real non-symlink directory.",
            )));
        }
    }

    validate_sqlite_file_entry(database_path, require_existing_db)?;
    for suffix in ["-wal", "-shm", "-journal"] {
        let mut sidecar = OsString::from(database_path.as_os_str());
        sidecar.push(suffix);
        validate_sqlite_file_entry(Path::new(&sidecar), false)?;
    }
    Ok(())
}

/// Upgrades or initializes the disposable `SQLite` schema to [`INDEX_SCHEMA_VERSION`].
fn initialize_index_schema(connection: &Connection) -> Result<(), CoreError> {
    let user_version: i64 = connection
        .query_row("PRAGMA user_version", [], |row| row.get(0))
        .map_err(wrap_sqlite_error)?;
    if user_version != INDEX_SCHEMA_VERSION {
        connection
            .execute_batch(INDEX_RESET_SQL)
            .map_err(wrap_sqlite_error)?;
    }
    connection
        .execute_batch(INDEX_TABLES_SQL)
        .map_err(wrap_sqlite_error)?;
    connection
        .execute_batch(INDEX_SECONDARY_INDEXES_SQL)
        .map_err(wrap_sqlite_error)?;
    if user_version != INDEX_SCHEMA_VERSION {
        connection
            .pragma_update(None, "user_version", INDEX_SCHEMA_VERSION)
            .map_err(wrap_sqlite_error)?;
    }
    Ok(())
}

/// Validates `database_path`, its parent directory, and its sidecars, then resolves the parent
/// directory canonically so bundled `SQLite` (`-DSQLITE_USE_URI`) can never interpret a relative
/// `file:` path as a URI.
fn prepare_safe_sqlite_open_path(
    database_path: &Path,
    allow_create_parent: bool,
    require_existing_db: bool,
) -> Result<PathBuf, CoreError> {
    validate_sqlite_database_paths(database_path, allow_create_parent, require_existing_db)?;
    let parent_directory = database_path.parent().ok_or_else(|| {
        CoreError::Io(IoError::new(
            ErrorKind::InvalidInput,
            "SQLite index path must have a parent directory.",
        ))
    })?;
    let file_name = database_path.file_name().ok_or_else(|| {
        CoreError::Io(IoError::new(
            ErrorKind::InvalidInput,
            "SQLite index path must end with a file name.",
        ))
    })?;
    let canonical_parent = fs::canonicalize(parent_directory)?;
    let resolved_path = canonical_parent.join(file_name);
    if resolved_path
        .as_os_str()
        .to_str()
        .is_some_and(|text| text.starts_with("file:"))
    {
        return Err(CoreError::Io(IoError::new(
            ErrorKind::InvalidInput,
            "SQLite index path must not resolve to a file: URI prefix.",
        )));
    }
    Ok(resolved_path)
}

/// Fetches all indexed entities up to [`MAX_VAULT_FILES`] ordered deterministically into an
/// exact-capacity vector and attaches their direct `entity_fields` in a single ordered scan inside
/// the caller's active read snapshot.
fn query_all_entity_summaries(connection: &Connection) -> Result<Vec<EntitySummary>, CoreError> {
    let expected_count = query_count(connection, "SELECT COUNT(*) FROM entities")
        .unwrap_or(0)
        .min(MAX_VAULT_FILES);
    let limit_i64 = i64::try_from(MAX_VAULT_FILES).unwrap_or(250_000);
    let mut statement = connection
        .prepare(
            "SELECT id, relative_path, directive, title_plain, modified, block_count
             FROM entities
             ORDER BY title_plain COLLATE NOCASE ASC, relative_path ASC
             LIMIT ?1",
        )
        .map_err(wrap_sqlite_error)?;
    let rows = statement
        .query_map(params![limit_i64], map_entity_summary_row)
        .map_err(wrap_sqlite_error)?;
    let mut summaries = Vec::with_capacity(expected_count);
    for row_result in rows {
        summaries.push(row_result.map_err(wrap_sqlite_error)?);
    }
    attach_all_entity_fields_single_pass(connection, &mut summaries)?;
    Ok(summaries)
}

/// Verifies a single `SQLite` file or sidecar is a non-symlink regular file (or absent when allowed),
/// probing existing files with no-follow/non-blocking open to reject FIFOs and TOCTOU symlink swaps.
fn validate_sqlite_file_entry(path: &Path, require_exists: bool) -> Result<(), CoreError> {
    match fs::symlink_metadata(path) {
        Ok(metadata) => {
            if is_symlink_or_reparse_point(&metadata) || !metadata.file_type().is_file() {
                return Err(CoreError::Io(IoError::new(
                    ErrorKind::InvalidInput,
                    "SQLite index path must be a regular non-symlink file.",
                )));
            }
            let _ = open_regular_file_nofollow(path)?;
            Ok(())
        }
        Err(error) if error.kind() == ErrorKind::NotFound => {
            if require_exists {
                Err(CoreError::Io(error))
            } else {
                Ok(())
            }
        }
        Err(error) => Err(CoreError::Io(error)),
    }
}

#[cfg(test)]
mod tests {
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::time::{SystemTime, UNIX_EPOCH};

    use stratomicon_library::nom_base::parse_nom_base_str;
    use stratomicon_ruleset::{compile, RulesetInput, RulesetOrigin};

    use crate::nom::LinkKind;

    use super::super::schema::INDEX_FILE_NAME;
    use super::*;

    static TEST_INDEX_SEQUENCE: AtomicU64 = AtomicU64::new(0);

    fn temp_index_path(tag: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_or(0, |duration| duration.as_nanos());
        let sequence = TEST_INDEX_SEQUENCE.fetch_add(1, Ordering::Relaxed);
        std::env::temp_dir()
            .join(format!(
                "stratomicon-index-{tag}-{}-{nanos}-{sequence}",
                std::process::id()
            ))
            .join(INDEX_FILE_NAME)
    }

    #[test]
    fn universal_sqlite_index_queries_custom_plugin_entities_fields_blocks_and_field_ref_backlinks()
    {
        let db_path = temp_index_path("universal");
        let mut index = VaultIndex::open(&db_path).expect("open sqlite v4");

        let ruleset_ast = parse_nom_base_str(
            r"NOM 1.0.0

ruleset 9aCmErS001 2026-12-06T00:00:00Z {
    ruleset_spec 0.5.0
    version 0.1.0
    namespace acme

    entity_rule ent-board 2026-12-06T00:00:00Z {
        directive acme::board
        blocks open
        field parent_board {
            name parent_board
            cardinality 0 1
            arg 1 {
                type entity_id
            }
        }
    }
}
",
        )
        .expect("ruleset parse");
        let registry = compile(&[RulesetInput {
            file_node: &ruleset_ast,
            origin: RulesetOrigin::External,
            verified_namespace: "acme",
        }])
        .expect("ruleset compile");

        let root_board = parse_nom_base_str(
            r#"NOM 1.0.0

acme::board 4bOaRd0001 2026-12-06T12:00:00Z {
    tags "roadmap" "q4"

    acme::card c1 2026-12-06T12:00:00Z {
        state open
        summary "Ship universal index"
    }
}
"#,
        )
        .expect("root board parse");
        let child_board = parse_nom_base_str(
            r#"NOM 1.0.0

acme::board 5bOaRd0002 2026-12-06T12:00:00Z {
    parent_board 4bOaRd0001

    acme::card c2 2026-12-06T12:00:00Z {
        state done
        summary "References [[4bOaRd0001:c1|Root card]]"
    }
}
"#,
        )
        .expect("child board parse");

        let root_path = RelativeNomPath::parse("boards/Roadmap.nom").expect("root path");
        let child_path = RelativeNomPath::parse("boards/Sprint.nom").expect("child path");
        index
            .upsert_entity(
                &root_path,
                &root_board,
                &registry,
                FileStatSignature::default(),
                "sha256:root",
            )
            .expect("upsert root");
        index
            .upsert_entity(
                &child_path,
                &child_board,
                &registry,
                FileStatSignature::default(),
                "sha256:child",
            )
            .expect("upsert child");

        let stats = index.get_stats().expect("stats");
        assert_eq!(stats.entity_count, 2);
        assert_eq!(
            stats.entity_counts_by_directive.get("acme::board"),
            Some(&2)
        );
        assert_eq!(stats.block_count, 2);
        assert_eq!(stats.link_count, 2);
        assert_eq!(stats.broken_link_count, 0);

        let backlinks = index.get_backlinks("4bOaRd0001").expect("backlinks");
        assert_eq!(backlinks.len(), 2);
        assert!(backlinks.iter().any(
            |link| link.link_kind == LinkKind::FieldRef && link.source_field == "parent_board"
        ));
        assert!(backlinks
            .iter()
            .any(|link| link.link_kind == LinkKind::Inline
                && link.label.as_deref() == Some("Root card")));

        let open_cards = index
            .list_entities(&EntityFilter {
                block_directive: Some("acme::card".to_owned()),
                block_field_name: Some("state".to_owned()),
                block_field_value: Some("OPEN".to_owned()),
                directive: Some("acme::board".to_owned()),
                ..EntityFilter::default()
            })
            .expect("filter by custom block field case-insensitively");
        assert_eq!(open_cards.len(), 1);
        assert_eq!(open_cards[0].id, "4bOaRd0001");
        assert_eq!(open_cards[0].fields.len(), 1);
        assert_eq!(open_cards[0].fields[0].name, "tags");

        let _ = fs::remove_dir_all(db_path.parent().expect("parent"));
    }

    #[test]
    fn folder_prefix_range_matches_strict_descendants_without_sibling_leaks() {
        let db_path = temp_index_path("prefix-range");
        let mut index = VaultIndex::open(&db_path).expect("open sqlite v4");
        let registry = CompiledRegistry::empty();

        let paths = [
            ("4pRfX00001", "notes/alpha.nom"),
            ("4pRfX00002", "notes/sub/beta.nom"),
            ("4pRfX00003", "notes-other/gamma.nom"),
            ("4pRfX00004", "notes0/delta.nom"),
            ("4pRfX00005", "notes_extra/epsilon.nom"),
            ("4pRfX00006", "notes.nom"),
        ];
        for (entity_id, raw_path) in paths {
            let source = format!("NOM 1.0.0\n\nrecord {entity_id} 2026-12-06T12:00:00Z {{\n}}\n");
            let file = parse_nom_base_str(&source).expect("parse fixture");
            let relative = RelativeNomPath::parse(raw_path).expect("parse path");
            index
                .upsert_entity(
                    &relative,
                    &file,
                    &registry,
                    FileStatSignature::default(),
                    "sha256:fixture",
                )
                .expect("upsert fixture");
        }

        let planned = index
            .plan_folder_prefix_rename("notes", "archive")
            .expect("plan folder rename");
        assert_eq!(planned.len(), 2);
        assert_eq!(planned[0].1.as_str(), "archive/alpha.nom");
        assert_eq!(planned[1].1.as_str(), "archive/sub/beta.nom");

        let deleted = index
            .delete_entities_in_folder("notes")
            .expect("delete folder entities");
        assert_eq!(deleted, 2);
        assert_eq!(index.get_stats().expect("stats").entity_count, 4);

        let _ = fs::remove_dir_all(db_path.parent().expect("parent"));
    }

    #[test]
    fn fts5_trigram_search_handles_substrings_unicode_operators_renames_deletes_and_short_fallback()
    {
        let db_path = temp_index_path("fts5-trigram");
        let mut index = VaultIndex::open(&db_path).expect("open sqlite v5");
        let registry = CompiledRegistry::empty();

        let alpha = parse_nom_base_str(
            r#"NOM 1.0.0

record 4fTsAlPh01 2026-12-06T12:00:00Z {
    tags "roadmap" "q4" "Äpfel"

    note n1 2026-12-06T12:00:00Z {
        body "Operator AND NOT title_plain:fake quote \"hello\" inside body"
    }
}
"#,
        )
        .expect("parse alpha");
        let beta = parse_nom_base_str(
            r#"NOM 1.0.0

record 5fTsBeTa02 2026-12-06T12:00:00Z {
    tags "archive"
}
"#,
        )
        .expect("parse beta");

        let alpha_path = RelativeNomPath::parse("notes/ProjectAtlas.nom").expect("alpha path");
        let beta_path = RelativeNomPath::parse("other/Backlog.nom").expect("beta path");
        index
            .upsert_entity(
                &alpha_path,
                &alpha,
                &registry,
                FileStatSignature::default(),
                "sha256:alpha",
            )
            .expect("upsert alpha");
        index
            .upsert_entity(
                &beta_path,
                &beta,
                &registry,
                FileStatSignature::default(),
                "sha256:beta",
            )
            .expect("upsert beta");

        let search = |idx: &VaultIndex, term: &str| -> Vec<String> {
            idx.list_entities(&EntityFilter {
                search_query: Some(term.to_owned()),
                ..EntityFilter::default()
            })
            .expect("search must succeed")
            .into_iter()
            .map(|item| item.id)
            .collect()
        };

        // Mid-word trigram substring, Unicode case-folding, FTS5 literal operators & quotes.
        assert_eq!(search(&index, "ctatl"), vec!["4fTsAlPh01"]);
        assert_eq!(search(&index, "oadma"), vec!["4fTsAlPh01"]);
        assert_eq!(search(&index, "ÄPFEL"), vec!["4fTsAlPh01"]);
        assert_eq!(search(&index, "AND NOT"), vec!["4fTsAlPh01"]);
        assert_eq!(search(&index, "title_plain:fake"), vec!["4fTsAlPh01"]);
        assert_eq!(search(&index, "quote \"hello\""), vec!["4fTsAlPh01"]);

        // Short 2-char query uses LIKE fallback cleanly.
        assert_eq!(search(&index, "q4"), vec!["4fTsAlPh01"]);

        // Cross-field boundary must not falsely match across separate tags/blocks.
        assert_eq!(search(&index, "q4 operator"), Vec::<String>::new());

        // Path rename updates FTS5 via full entity upsert.
        let renamed_path = RelativeNomPath::parse("archive/LaunchPlan.nom").expect("renamed path");
        index
            .upsert_entity(
                &renamed_path,
                &alpha,
                &registry,
                FileStatSignature::default(),
                "sha256:alpha",
            )
            .expect("upsert renamed alpha");
        assert_eq!(search(&index, "ctatl"), Vec::<String>::new());
        assert_eq!(search(&index, "launchplan"), vec!["4fTsAlPh01"]);

        // Folder prefix rename updates FTS5 in place.
        let planned = index
            .plan_folder_prefix_rename("archive", "shipped")
            .expect("plan rename");
        index
            .apply_folder_prefix_rename(&planned)
            .expect("apply rename");
        assert_eq!(search(&index, "shipped/launch"), vec!["4fTsAlPh01"]);

        // Deleting entity triggers AFTER DELETE cleanup on FTS5.
        index.delete_entity("4fTsAlPh01").expect("delete alpha");
        assert_eq!(search(&index, "launchplan"), Vec::<String>::new());
        assert_eq!(search(&index, "backlog"), vec!["5fTsBeTa02"]);

        // trim_memory succeeds cleanly on active database.
        index.trim_memory().expect("trim_memory must succeed");

        let _ = fs::remove_dir_all(db_path.parent().expect("parent"));
    }

    #[test]
    fn incremental_sync_preserves_entities_across_swaps_and_renames_and_searches_unicode_and_long_blocks(
    ) {
        let vault_root = temp_index_path("sync-swap")
            .parent()
            .expect("parent")
            .to_path_buf();
        fs::create_dir_all(&vault_root).expect("vault dir");
        let db_path = vault_root.join(".stratomicon").join(INDEX_FILE_NAME);
        let mut index = VaultIndex::open(&db_path).expect("open sqlite v5");
        let registry = CompiledRegistry::empty();

        let long_padding = "x".repeat(2_048);
        let doc_a = format!(
            concat!(
                "NOM 1.0.0\n\n",
                "record 4sWaPa0001 2026-12-06T12:00:00Z {{\n",
                "    note n1 2026-12-06T12:00:00Z {{\n",
                "        body \"{long_padding} DeepNeedleToken\"\n",
                "    }}\n",
                "}}\n",
            ),
            long_padding = long_padding
        );
        let doc_b = concat!(
            "NOM 1.0.0\n\n",
            "record 5sWaPb0002 2026-12-06T12:00:00Z {\n",
            "    note n2 2026-12-06T12:00:00Z {\n",
            "        body \"Ölquelle\"\n",
            "    }\n",
            "}\n",
        );

        let path_a = vault_root.join("a.nom");
        let path_b = vault_root.join("b.nom");
        let path_unicode = vault_root.join("Über.nom");
        let path_upper = vault_root.join("Upper.NOM");
        fs::write(&path_a, &doc_a).expect("write a.nom");
        fs::write(&path_b, doc_b).expect("write b.nom");
        fs::write(
            &path_unicode,
            "NOM 1.0.0\n\nrecord 6uNiCoD003 2026-12-06T12:00:00Z {\n}\n",
        )
        .expect("write Über.nom");
        fs::write(
            &path_upper,
            "NOM 1.0.0\n\nrecord 7uPpErN004 2026-12-06T12:00:00Z {\n}\n",
        )
        .expect("write Upper.NOM");

        let initial_stats = index
            .sync_from_vault_directory(&vault_root, &registry)
            .expect("initial sync");
        assert_eq!(initial_stats.entity_count, 4);

        // Search past 1,024-byte block truncation must find DeepNeedleToken in FTS5.
        let deep_hits = index
            .list_entities(&EntityFilter {
                search_query: Some("DeepNeedleToken".to_owned()),
                ..EntityFilter::default()
            })
            .expect("deep block search");
        assert_eq!(deep_hits.len(), 1);
        assert_eq!(deep_hits[0].id, "4sWaPa0001");

        // Short 1-2 char non-ASCII Unicode case-insensitive search must match Über.nom and Ölquelle.
        let ueber_hits = index
            .list_entities(&EntityFilter {
                search_query: Some("Üb".to_owned()),
                ..EntityFilter::default()
            })
            .expect("unicode short search");
        assert_eq!(ueber_hits.len(), 1);
        assert_eq!(ueber_hits[0].id, "6uNiCoD003");
        let oel_hits = index
            .list_entities(&EntityFilter {
                search_query: Some("öl".to_owned()),
                ..EntityFilter::default()
            })
            .expect("unicode lowercase short search");
        assert_eq!(oel_hits.len(), 1);
        assert_eq!(oel_hits[0].id, "5sWaPb0002");

        // Swap a.nom <-> b.nom contents so a.nom now carries ID_2 and b.nom carries ID_1.
        let swapped_a = format!("{doc_b}\n");
        let swapped_b = format!("{doc_a}\n");
        fs::write(&path_a, swapped_a).expect("swap a.nom");
        fs::write(&path_b, swapped_b).expect("swap b.nom");
        let swapped_stats = index
            .sync_from_vault_directory(&vault_root, &registry)
            .expect("incremental swap sync");
        assert_eq!(swapped_stats.entity_count, 4);
        assert_eq!(
            index
                .find_relative_path("5sWaPb0002")
                .expect("lookup swapped b")
                .map(|p| p.as_str().to_owned()),
            Some("a.nom".to_owned())
        );
        assert_eq!(
            index
                .find_relative_path("4sWaPa0001")
                .expect("lookup swapped a")
                .map(|p| p.as_str().to_owned()),
            Some("b.nom".to_owned())
        );

        let _ = fs::remove_dir_all(&vault_root);
    }

    #[test]
    fn upsert_entity_atomically_replaces_different_entity_id_occupying_same_path() {
        let db_path = temp_index_path("atomic-upsert-same-path");
        let mut index = VaultIndex::open(&db_path).expect("open index");
        let registry = CompiledRegistry::empty();
        let path = RelativeNomPath::parse("Shared.nom").expect("valid path");

        let first =
            parse_nom_base_str("NOM 1.0.0\n\ndocument 1aBcDeFg01 2026-12-06T12:00:00Z {\n}\n")
                .expect("parse first");
        let second =
            parse_nom_base_str("NOM 1.0.0\n\ndocument 2xYzWvUt02 2026-12-06T12:05:00Z {\n}\n")
                .expect("parse second");

        index
            .upsert_entity(
                &path,
                &first,
                &registry,
                FileStatSignature::default(),
                "sha256:0000000000000000000000000000000000000000000000000000000000000001",
            )
            .expect("insert first");
        index
            .upsert_entity(
                &path,
                &second,
                &registry,
                FileStatSignature::default(),
                "sha256:0000000000000000000000000000000000000000000000000000000000000002",
            )
            .expect("atomic upsert replacing prior entity at same relative_path");

        assert!(
            index
                .find_relative_path("1aBcDeFg01")
                .expect("lookup old id")
                .is_none(),
            "prior entity ID at Shared.nom must be atomically removed"
        );
        assert_eq!(
            index
                .find_relative_path("2xYzWvUt02")
                .expect("lookup new id")
                .map(|p| p.as_str().to_owned()),
            Some("Shared.nom".to_owned())
        );
        assert_eq!(index.get_stats().expect("stats").entity_count, 1);

        let _ = fs::remove_file(&db_path);
    }

    #[cfg(unix)]
    #[test]
    fn vault_index_and_read_only_open_reject_symlinks_sidecars_and_fifos() {
        use std::os::unix::fs::symlink;
        use std::process::Command;

        let base = temp_index_path("symlink-db")
            .parent()
            .expect("parent")
            .to_path_buf();
        let vault_root = base.join("vault");
        let outside_dir = base.join("outside");
        let metadata_dir = vault_root.join(".stratomicon");
        fs::create_dir_all(&metadata_dir).expect("create metadata dir");
        fs::create_dir_all(&outside_dir).expect("create outside dir");

        let outside_db = outside_dir.join("victim.sqlite3");
        let outside_wal_victim = outside_dir.join("victim.txt");
        fs::write(&outside_wal_victim, "do-not-overwrite").expect("write outside victim");

        // Case 1: dangling symlink at index.sqlite3 must not create a database outside the vault.
        let db_path = metadata_dir.join(INDEX_FILE_NAME);
        symlink(&outside_db, &db_path).expect("create dangling db symlink");
        assert!(
            VaultIndex::open(&db_path).is_err(),
            "VaultIndex::open must reject symlinked index.sqlite3"
        );
        assert!(
            !outside_db.exists(),
            "VaultIndex::open must not create file outside vault"
        );
        assert!(
            ReadOnlyVaultIndex::open(&db_path).is_err(),
            "ReadOnlyVaultIndex::open must reject symlinked index.sqlite3"
        );

        // Case 2: symlink at index.sqlite3-wal must not overwrite an external target file.
        fs::remove_file(&db_path).expect("remove db symlink");
        let wal_path = metadata_dir.join("index.sqlite3-wal");
        symlink(&outside_wal_victim, &wal_path).expect("create wal symlink");
        assert!(
            VaultIndex::open(&db_path).is_err(),
            "VaultIndex::open must reject symlinked -wal sidecar"
        );
        assert_eq!(
            fs::read_to_string(&outside_wal_victim).expect("read outside victim"),
            "do-not-overwrite"
        );

        // Case 3: symlink at index.sqlite3-shm must also be rejected.
        fs::remove_file(&wal_path).expect("remove wal symlink");
        let shm_path = metadata_dir.join("index.sqlite3-shm");
        symlink(&outside_wal_victim, &shm_path).expect("create shm symlink");
        assert!(
            VaultIndex::open(&db_path).is_err(),
            "VaultIndex::open must reject symlinked -shm sidecar"
        );
        fs::remove_file(&shm_path).expect("remove shm symlink");

        // Case 4: symlinked parent metadata directory must be rejected.
        let symlink_vault = base.join("symlink-vault");
        fs::create_dir_all(&symlink_vault).expect("create symlink vault");
        symlink(&outside_dir, symlink_vault.join(".stratomicon")).expect("symlink metadata dir");
        let escaped_db = symlink_vault.join(".stratomicon").join(INDEX_FILE_NAME);
        assert!(
            VaultIndex::open(&escaped_db).is_err(),
            "VaultIndex::open must reject symlinked parent directory"
        );
        assert!(
            !outside_dir.join(INDEX_FILE_NAME).exists(),
            "must not create index.sqlite3 inside symlinked parent directory"
        );

        // Case 5: FIFO at index.sqlite3 must fail immediately without hanging.
        let fifo_db = metadata_dir.join("fifo.sqlite3");
        if Command::new("mkfifo")
            .arg(&fifo_db)
            .status()
            .is_ok_and(|exit| exit.success())
        {
            assert!(
                VaultIndex::open(&fifo_db).is_err(),
                "VaultIndex::open must reject FIFO without blocking"
            );
            assert!(
                ReadOnlyVaultIndex::open(&fifo_db).is_err(),
                "ReadOnlyVaultIndex::open must reject FIFO without blocking"
            );
        }

        let _ = fs::remove_dir_all(&base);
    }

    #[cfg(unix)]
    #[test]
    fn vault_index_open_and_staging_open_do_not_interpret_sqlite_file_uri() {
        use std::os::unix::fs::symlink;

        struct CleanupPaths {
            directories: Vec<PathBuf>,
            files: Vec<PathBuf>,
        }

        impl Drop for CleanupPaths {
            fn drop(&mut self) {
                for file_path in &self.files {
                    let _ = fs::remove_file(file_path);
                }
                for directory_path in &self.directories {
                    let _ = fs::remove_dir_all(directory_path);
                }
            }
        }

        let base = temp_index_path("uri-bypass")
            .parent()
            .expect("parent")
            .to_path_buf();
        fs::create_dir_all(&base).expect("create base dir");

        let unique_open = format!(
            "stratomicon-uri-bypass-open-{}-{}",
            std::process::id(),
            TEST_INDEX_SEQUENCE.fetch_add(1, Ordering::Relaxed)
        );
        let unique_staging = format!(
            "stratomicon-uri-bypass-staging-{}-{}",
            std::process::id(),
            TEST_INDEX_SEQUENCE.fetch_add(1, Ordering::Relaxed)
        );

        let victim_open = base.join("outside-victim-open.sqlite3");
        let victim_staging = base.join("outside-victim-staging.sqlite3");
        let cwd_symlink_open = PathBuf::from(&unique_open);
        let cwd_symlink_staging = PathBuf::from(&unique_staging);
        let uri_vault_open = PathBuf::from(format!("file:{unique_open}#"));
        let uri_vault_staging = PathBuf::from(format!("file:{unique_staging}#"));

        let _cleanup = CleanupPaths {
            directories: vec![
                uri_vault_open.clone(),
                uri_vault_staging.clone(),
                base.clone(),
            ],
            files: vec![cwd_symlink_open.clone(), cwd_symlink_staging.clone()],
        };

        symlink(&victim_open, &cwd_symlink_open).expect("create open target symlink");
        let database_path_open = uri_vault_open.join(".stratomicon").join(INDEX_FILE_NAME);
        let opened = VaultIndex::open(&database_path_open);
        assert!(
            opened.is_ok(),
            "VaultIndex::open must succeed on literal file: directory path: {:?}",
            opened.err()
        );
        drop(opened);
        assert!(
            !victim_open.exists(),
            "VaultIndex::open must not parse file: URIs or follow external symlinks via SQLITE_OPEN_URI"
        );
        assert!(
            database_path_open.is_file(),
            "VaultIndex::open must create the database literally at database_path"
        );
        let read_only = ReadOnlyVaultIndex::open(&database_path_open);
        assert!(
            read_only.is_ok(),
            "ReadOnlyVaultIndex::open must open literal file: directory path without URI parsing"
        );
        drop(read_only);
        assert!(
            !victim_open.exists(),
            "ReadOnlyVaultIndex::open must not follow external symlinks via SQLITE_OPEN_URI"
        );

        symlink(&victim_staging, &cwd_symlink_staging).expect("create staging target symlink");
        let database_path_staging = uri_vault_staging.join(".stratomicon").join(INDEX_FILE_NAME);
        let opened_staging = VaultIndex::open_staging_bulk(&database_path_staging);
        assert!(
            opened_staging.is_ok(),
            "VaultIndex::open_staging_bulk must succeed on literal file: directory path"
        );
        drop(opened_staging);
        assert!(
            !victim_staging.exists(),
            "VaultIndex::open_staging_bulk must not parse file: URIs or follow external symlinks via SQLITE_OPEN_URI"
        );
        assert!(
            database_path_staging.is_file(),
            "VaultIndex::open_staging_bulk must create the database literally at database_path"
        );
    }

    #[test]
    fn finalize_for_rename_returns_error_when_external_reader_pins_wal_checkpoint() {
        let database_path = temp_index_path("finalize-blocked-wal");
        let parent_directory = database_path.parent().expect("parent").to_path_buf();
        let mut index = VaultIndex::open(&database_path).expect("open index");
        let registry = CompiledRegistry::empty();

        let alpha_path = RelativeNomPath::parse("Alpha.nom").expect("parse Alpha.nom");
        let alpha_file =
            parse_nom_base_str("NOM 1.0.0\n\nrecord 4aLpHa0001 2026-12-23T09:00:00Z {\n}\n")
                .expect("parse Alpha");
        index
            .upsert_entity(
                &alpha_path,
                &alpha_file,
                &registry,
                FileStatSignature::default(),
                "sha256:alpha",
            )
            .expect("upsert Alpha");
        index.trim_memory().expect("checkpoint Alpha");

        let external_reader = Connection::open_with_flags(
            &database_path,
            OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
        )
        .expect("open external reader");
        external_reader
            .execute_batch("BEGIN; SELECT COUNT(*) FROM entities;")
            .expect("pin WAL read mark");

        let beta_path = RelativeNomPath::parse("Beta.nom").expect("parse Beta.nom");
        let beta_file =
            parse_nom_base_str("NOM 1.0.0\n\nrecord 5bEtAb0002 2026-12-23T09:01:00Z {\n}\n")
                .expect("parse Beta");
        index
            .upsert_entity(
                &beta_path,
                &beta_file,
                &registry,
                FileStatSignature::default(),
                "sha256:beta",
            )
            .expect("upsert Beta into WAL");
        index.set_busy_timeout_for_test(std::time::Duration::from_millis(50));

        let finalize_result = index.finalize_for_rename();
        drop(external_reader);
        let _ = fs::remove_dir_all(&parent_directory);

        assert!(
            finalize_result.is_err(),
            "finalize_for_rename must return Err when WAL checkpoint is blocked by an active reader"
        );
    }

    #[test]
    fn open_applies_journal_size_limit_and_trim_memory_truncates_wal_without_blocking_readers() {
        let database_path = temp_index_path("trim-truncate-wal");
        let parent_directory = database_path.parent().expect("parent").to_path_buf();
        let wal_path = PathBuf::from(format!("{}-wal", database_path.display()));
        let mut index = VaultIndex::open(&database_path).expect("open index");
        let registry = CompiledRegistry::empty();

        let expected_limit: i64 = if cfg!(target_os = "android") {
            1_048_576
        } else {
            2_097_152
        };
        let journal_limit: i64 = index
            .connection
            .query_row("PRAGMA journal_size_limit", [], |row| row.get(0))
            .expect("query journal_size_limit");
        assert_eq!(
            journal_limit, expected_limit,
            "VaultIndex::open must configure a bounded PRAGMA journal_size_limit"
        );

        let alpha_path = RelativeNomPath::parse("Alpha.nom").expect("parse Alpha.nom");
        let alpha_file =
            parse_nom_base_str("NOM 1.0.0\n\nrecord 4aLpHa0001 2026-12-23T09:00:00Z {\n}\n")
                .expect("parse Alpha");
        index
            .upsert_entity(
                &alpha_path,
                &alpha_file,
                &registry,
                FileStatSignature::default(),
                "sha256:alpha",
            )
            .expect("upsert Alpha");
        let wal_len_before = fs::metadata(&wal_path).map_or(0, |meta| meta.len());
        assert!(
            wal_len_before > 0,
            "WAL file should contain frames before trim_memory"
        );

        index
            .trim_memory()
            .expect("trim_memory truncates unblocked WAL");
        let wal_len_after = fs::metadata(&wal_path).map_or(0, |meta| meta.len());
        assert_eq!(
            wal_len_after, 0,
            "trim_memory must truncate unpinned WAL file to 0 bytes"
        );

        // Pin WAL read mark with an external reader and verify trim_memory does not fail or stall.
        let external_reader = Connection::open_with_flags(
            &database_path,
            OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
        )
        .expect("open external reader");
        external_reader
            .execute_batch("BEGIN; SELECT COUNT(*) FROM entities;")
            .expect("pin WAL snapshot");

        let beta_path = RelativeNomPath::parse("Beta.nom").expect("parse Beta.nom");
        let beta_file =
            parse_nom_base_str("NOM 1.0.0\n\nrecord 5bEtAb0002 2026-12-23T09:01:00Z {\n}\n")
                .expect("parse Beta");
        index
            .upsert_entity(
                &beta_path,
                &beta_file,
                &registry,
                FileStatSignature::default(),
                "sha256:beta",
            )
            .expect("upsert Beta while reader pins WAL");

        let started = std::time::Instant::now();
        index
            .trim_memory()
            .expect("trim_memory must remain non-fatal when WAL is pinned by a reader");
        assert!(
            started.elapsed() < std::time::Duration::from_secs(1),
            "trim_memory must not stall on busy_timeout while a reader pins WAL"
        );

        let restored_timeout: i64 = index
            .connection
            .query_row("PRAGMA busy_timeout", [], |row| row.get(0))
            .expect("query busy_timeout");
        assert_eq!(
            restored_timeout, 5_000,
            "trim_memory must restore PRAGMA busy_timeout after checkpoint"
        );

        drop(external_reader);
        index
            .trim_memory()
            .expect("trim_memory truncates WAL after reader releases snapshot");
        let wal_len_final = fs::metadata(&wal_path).map_or(0, |meta| meta.len());
        assert_eq!(
            wal_len_final, 0,
            "trim_memory must truncate WAL once external reader closes"
        );

        drop(index);
        let _ = fs::remove_dir_all(&parent_directory);
    }

    #[test]
    fn find_entities_by_path_case_insensitive_uses_covering_index_without_table_scan() {
        let db_path = temp_index_path("path-lower-index");
        let mut index = VaultIndex::open(&db_path).expect("open sqlite v7");
        let registry = CompiledRegistry::empty();

        let doc_a =
            parse_nom_base_str("NOM 1.0.0\n\ndocument 4pAtHl0001 2026-12-28T00:00:00Z {\n}\n")
                .expect("parse doc A");
        let doc_b =
            parse_nom_base_str("NOM 1.0.0\n\ndocument 4pAtHl0002 2026-12-28T00:00:00Z {\n}\n")
                .expect("parse doc B");
        index
            .upsert_entity(
                &RelativeNomPath::parse("Notes/Äpfel.nom").expect("path A"),
                &doc_a,
                &registry,
                FileStatSignature::default(),
                "sha256:a",
            )
            .expect("upsert A");
        index
            .upsert_entity(
                &RelativeNomPath::parse("Notes/Alpha.nom").expect("path B"),
                &doc_b,
                &registry,
                FileStatSignature::default(),
                "sha256:b",
            )
            .expect("upsert B");

        let unicode_matches = index
            .find_entities_by_path_case_insensitive("NOTES/äpfel.nom")
            .expect("unicode case-insensitive lookup");
        assert_eq!(unicode_matches.len(), 1);
        assert_eq!(unicode_matches[0].0, "4pAtHl0001");
        assert_eq!(unicode_matches[0].1.as_str(), "Notes/Äpfel.nom");

        // Folder prefix rename must update relative_path_lower so case-insensitive lookups stay exact.
        let planned = index
            .plan_folder_prefix_rename("Notes", "Archive")
            .expect("plan rename");
        index
            .apply_folder_prefix_rename(&planned)
            .expect("apply rename");
        assert_eq!(
            index
                .find_entities_by_path_case_insensitive("notes/äpfel.nom")
                .expect("old path absent")
                .len(),
            0
        );
        let renamed_matches = index
            .find_entities_by_path_case_insensitive("archive/ÄPFEL.nom")
            .expect("renamed path match");
        assert_eq!(renamed_matches.len(), 1);
        assert_eq!(renamed_matches[0].1.as_str(), "Archive/Äpfel.nom");

        // Assert SQLite query plan seeks idx_entities_relative_path_lower with zero SCAN entities.
        let mut plan_stmt = index
            .connection
            .prepare(
                "EXPLAIN QUERY PLAN
                 SELECT id, relative_path
                 FROM entities
                 WHERE relative_path_lower = ?1
                 ORDER BY relative_path ASC",
            )
            .expect("prepare EXPLAIN QUERY PLAN");
        let plan_lines: Vec<String> = plan_stmt
            .query_map(params!["archive/äpfel.nom"], |row| row.get::<_, String>(3))
            .expect("query EXPLAIN QUERY PLAN")
            .collect::<Result<Vec<_>, _>>()
            .expect("collect plan lines");
        let joined_plan = plan_lines.join(" | ");
        assert!(
            joined_plan.contains("idx_entities_relative_path_lower"),
            "query plan must seek idx_entities_relative_path_lower, got: {joined_plan}"
        );
        assert!(
            !joined_plan.contains("SCAN entities"),
            "query plan must never perform a full SCAN entities, got: {joined_plan}"
        );

        drop(plan_stmt);
        drop(index);
        let _ = fs::remove_dir_all(db_path.parent().expect("parent"));
    }

    #[test]
    fn cached_get_stats_matches_fresh_sql_across_all_mutations_and_wal_readers() {
        let vault_root = temp_index_path("stats-cache-parity")
            .parent()
            .expect("parent")
            .to_path_buf();
        fs::create_dir_all(vault_root.join("notes")).expect("create vault notes dir");
        let db_path = vault_root.join(".stratomicon").join(INDEX_FILE_NAME);
        let mut index = VaultIndex::open(&db_path).expect("open index");
        let read_only = ReadOnlyVaultIndex::open(&db_path).expect("open read-only index");
        let registry = CompiledRegistry::empty();

        let assert_parity = |idx: &VaultIndex, ro: &ReadOnlyVaultIndex, step: &str| {
            let fresh = idx
                .query_stats_uncached_for_test()
                .expect("fresh stats SQL");
            let cached_first = idx.get_stats().expect("first get_stats");
            let cached_second = idx.get_stats().expect("second get_stats (cache hit)");
            let ro_first = ro.get_stats().expect("ro first get_stats");
            let ro_second = ro.get_stats().expect("ro second get_stats (cache hit)");
            assert_eq!(cached_first, fresh, "writer first stats mismatch at {step}");
            assert_eq!(
                cached_second, fresh,
                "writer cached stats mismatch at {step}"
            );
            assert_eq!(ro_first, fresh, "read-only stats mismatch at {step}");
            assert_eq!(
                ro_second, fresh,
                "read-only cached stats mismatch at {step}"
            );
        };

        assert_parity(&index, &read_only, "empty");

        // Create entity A with a broken link.
        let doc_a = parse_nom_base_str(
            "NOM 1.0.0\n\ndocument 4sTaTs0001 2026-12-28T00:00:00Z {\n    text b1 2026-12-28T00:00:00Z {\n        body \"Link [[4sTaTs0002]]\"\n    }\n}\n",
        )
        .expect("parse A");
        index
            .upsert_entity(
                &RelativeNomPath::parse("notes/A.nom").expect("path A"),
                &doc_a,
                &registry,
                FileStatSignature::default(),
                "sha256:a1",
            )
            .expect("upsert A");
        assert_parity(&index, &read_only, "after create A (broken link)");
        assert_eq!(index.get_stats().expect("stats").broken_link_count, 1);

        // Create target entity B resolving A's broken link.
        let doc_b = parse_nom_base_str(
            "NOM 1.0.0\n\ntemplate 4sTaTs0002 2026-12-28T00:00:00Z {\n    text b1 2026-12-28T00:00:00Z {\n        body \"Target\"\n    }\n}\n",
        )
        .expect("parse B");
        index
            .upsert_entity(
                &RelativeNomPath::parse("notes/B.nom").expect("path B"),
                &doc_b,
                &registry,
                FileStatSignature::default(),
                "sha256:b1",
            )
            .expect("upsert B");
        assert_parity(&index, &read_only, "after create B (resolved link)");
        assert_eq!(index.get_stats().expect("stats").broken_link_count, 0);

        // Edit A to add a second block and a new broken link.
        let doc_a_v2 = parse_nom_base_str(
            "NOM 1.0.0\n\ndocument 4sTaTs0001 2026-12-28T00:05:00Z {\n    text b1 2026-12-28T00:05:00Z {\n        body \"Link [[4sTaTs0002]] and [[9mIsSiNg01]]\"\n    }\n    text b2 2026-12-28T00:05:00Z {\n        body \"Second block\"\n    }\n}\n",
        )
        .expect("parse A v2");
        index
            .upsert_entity(
                &RelativeNomPath::parse("notes/A.nom").expect("path A"),
                &doc_a_v2,
                &registry,
                FileStatSignature::default(),
                "sha256:a2",
            )
            .expect("upsert A v2");
        assert_parity(&index, &read_only, "after edit A");

        // Move folder notes -> archive.
        let planned = index
            .plan_folder_prefix_rename("notes", "archive")
            .expect("plan folder rename");
        index
            .apply_folder_prefix_rename(&planned)
            .expect("apply folder rename");
        assert_parity(&index, &read_only, "after folder rename");

        // Delete entity B (turns A->B into broken link again).
        index.delete_entity("4sTaTs0002").expect("delete B");
        assert_parity(&index, &read_only, "after delete B");
        assert_eq!(index.get_stats().expect("stats").broken_link_count, 2);

        // Delete folder archive.
        let _ = index
            .delete_entities_in_folder("archive")
            .expect("delete archive");
        assert_parity(&index, &read_only, "after delete folder");
        assert_eq!(index.get_stats().expect("stats").entity_count, 0);

        // Rebuild from vault directory on disk.
        fs::write(
            vault_root.join("notes/Disk.nom"),
            "NOM 1.0.0\n\ndocument 4sTaTs0003 2026-12-28T00:10:00Z {\n    text b1 2026-12-28T00:10:00Z {\n        body \"Disk\"\n    }\n}\n",
        )
        .expect("write Disk.nom");
        let _ = index
            .rebuild_from_vault_directory_with_exclusions(
                &vault_root,
                &registry,
                &PathExclusionSet::empty(),
                None,
            )
            .expect("rebuild from disk");
        assert_parity(&index, &read_only, "after rebuild");
        assert_eq!(index.get_stats().expect("stats").entity_count, 1);

        drop(read_only);
        drop(index);
        let _ = fs::remove_dir_all(&vault_root);
    }

    #[test]
    fn list_entities_page_limit_plus_one_preserves_exact_boundaries() {
        let db_path = temp_index_path("list-entities-page-boundaries");
        let mut index = VaultIndex::open(&db_path).expect("open index");
        let registry = CompiledRegistry::empty();

        // Empty vault: offset 0 and offset > 0 both report exact total_count = 0.
        let empty_zero = index
            .list_entities_page(&EntityFilter {
                limit: Some(5),
                offset: Some(0),
                ..EntityFilter::default()
            })
            .expect("empty offset 0");
        assert_eq!(empty_zero.total_count, 0);
        assert_eq!(empty_zero.items, Vec::new());
        assert!(!empty_zero.has_more);

        let empty_past = index
            .list_entities_page(&EntityFilter {
                limit: Some(5),
                offset: Some(5),
                ..EntityFilter::default()
            })
            .expect("empty offset 5");
        assert_eq!(empty_past.total_count, 0);
        assert_eq!(empty_past.items, Vec::new());
        assert!(!empty_past.has_more);

        // Seed 10 entities to test exact full-page, final-page, partial-page, and past-end bounds.
        for number in 0..10_u32 {
            let source =
                format!("NOM 1.0.0\n\ndocument 4pGbNd{number:04} 2026-12-28T00:00:00Z {{\n}}\n");
            let file = parse_nom_base_str(&source).expect("parse doc");
            let path = RelativeNomPath::parse(&format!("notes/Doc{number:02}.nom")).expect("path");
            index
                .upsert_entity(
                    &path,
                    &file,
                    &registry,
                    FileStatSignature::default(),
                    "sha256:page",
                )
                .expect("upsert doc");
        }

        // First page with more rows remaining (offset 0, limit 5 -> probe sees 6 -> COUNT(*) = 10).
        let first_page = index
            .list_entities_page(&EntityFilter {
                limit: Some(5),
                offset: Some(0),
                ..EntityFilter::default()
            })
            .expect("first page");
        assert_eq!(first_page.total_count, 10);
        assert_eq!(first_page.items.len(), 5);
        assert!(first_page.has_more);
        assert_eq!(first_page.next_offset, Some(5));
        assert_eq!(first_page.next_cursor.as_deref(), Some("offset:5"));

        // Single exact-fit page (offset 0, limit 10 -> skips COUNT(*), exact total_count = 10).
        let exact_single = index
            .list_entities_page(&EntityFilter {
                limit: Some(10),
                offset: Some(0),
                ..EntityFilter::default()
            })
            .expect("exact single page");
        assert_eq!(exact_single.total_count, 10);
        assert_eq!(exact_single.items.len(), 10);
        assert!(!exact_single.has_more);
        assert!(exact_single.next_offset.is_none());

        // Exact final full page (offset 5, limit 5 -> skips COUNT(*), exact total_count = 10).
        let exact_final = index
            .list_entities_page(&EntityFilter {
                limit: Some(5),
                offset: Some(5),
                ..EntityFilter::default()
            })
            .expect("exact final page");
        assert_eq!(exact_final.total_count, 10);
        assert_eq!(exact_final.items.len(), 5);
        assert!(!exact_final.has_more);
        assert!(exact_final.next_offset.is_none());

        // Partial final page (offset 8, limit 5 -> skips COUNT(*), exact total_count = 10).
        let partial_final = index
            .list_entities_page(&EntityFilter {
                limit: Some(5),
                offset: Some(8),
                ..EntityFilter::default()
            })
            .expect("partial final page");
        assert_eq!(partial_final.total_count, 10);
        assert_eq!(partial_final.items.len(), 2);
        assert!(!partial_final.has_more);

        // Offset == total_count and offset > total_count fall back to COUNT(*) for exact total 10.
        for past_offset in [10, 25] {
            let past = index
                .list_entities_page(&EntityFilter {
                    limit: Some(5),
                    offset: Some(past_offset),
                    ..EntityFilter::default()
                })
                .expect("past-end page");
            assert_eq!(past.total_count, 10);
            assert_eq!(past.items, Vec::new());
            assert!(!past.has_more);
            assert!(past.next_offset.is_none());
        }

        // Verify ReadOnlyVaultIndex pagination parity across COUNT(*) and fast-path boundaries.
        let read_only = ReadOnlyVaultIndex::open(&db_path).expect("open read-only index");
        let ro_first = read_only
            .list_entities_page(&EntityFilter {
                limit: Some(5),
                offset: Some(0),
                ..EntityFilter::default()
            })
            .expect("read-only first page");
        assert_eq!(ro_first, first_page);
        let ro_final = read_only
            .list_entities_page(&EntityFilter {
                limit: Some(5),
                offset: Some(5),
                ..EntityFilter::default()
            })
            .expect("read-only final page");
        assert_eq!(ro_final, exact_final);
        drop(read_only);

        drop(index);
        let _ = fs::remove_dir_all(db_path.parent().expect("parent"));
    }

    #[test]
    fn upsert_large_entity_diff_preserves_exact_blocks_fields_fts_and_deletions() {
        let db_path = temp_index_path("large-entity-diff");
        let fresh_db_path = temp_index_path("large-entity-fresh");
        let mut index = VaultIndex::open(&db_path).expect("open diff index");
        let mut fresh_index = VaultIndex::open(&fresh_db_path).expect("open fresh index");
        let registry = CompiledRegistry::empty();
        let path = RelativeNomPath::parse("Large.nom").expect("parse path");

        let build_large_doc = |block_count: usize,
                               edited_index: Option<usize>,
                               skip_index: Option<usize>,
                               modified_ts: &str|
         -> String {
            use std::fmt::Write as _;
            let mut source = String::with_capacity(block_count * 128);
            let _ = writeln!(source, "NOM 1.0.0\n");
            let _ = writeln!(source, "record 4lRgDf0001 {modified_ts} {{");
            let _ = writeln!(source, "    tags \"large\"");
            for idx in 0..block_count {
                if skip_index == Some(idx) {
                    continue;
                }
                let weight = if edited_index == Some(idx) { 999 } else { idx };
                let body = if edited_index == Some(idx) {
                    format!("Edited block {idx} payload marker-edited.")
                } else {
                    format!("Block {idx} payload marker-base-{idx:03}.")
                };
                let _ = writeln!(source, "    item b{idx:03} {modified_ts} {{");
                let _ = writeln!(source, "        weight {weight}");
                let _ = writeln!(source, "        body \"{body}\"");
                let _ = writeln!(source, "    }}");
            }
            let _ = writeln!(source, "}}");
            source
        };

        // v1: 160 blocks (>= LARGE_ENTITY_BLOCK_DIFF_THRESHOLD).
        let v1_source = build_large_doc(160, None, None, "2026-12-30T10:00:00Z");
        let v1_file = parse_nom_base_str(&v1_source).expect("parse v1");
        index
            .upsert_entity(
                &path,
                &v1_file,
                &registry,
                FileStatSignature::default(),
                "sha256:v1",
            )
            .expect("upsert v1");
        assert_eq!(index.get_stats().expect("v1 stats").block_count, 160);

        // v2: modify block 5, delete block 10, append block 160 -> 160 total blocks.
        let v2_source = build_large_doc(161, Some(5), Some(10), "2026-12-30T10:05:00Z");
        let v2_file = parse_nom_base_str(&v2_source).expect("parse v2");
        index
            .upsert_entity(
                &path,
                &v2_file,
                &registry,
                FileStatSignature::default(),
                "sha256:v2",
            )
            .expect("upsert v2 via large diff path");
        fresh_index
            .upsert_entity(
                &path,
                &v2_file,
                &registry,
                FileStatSignature::default(),
                "sha256:v2",
            )
            .expect("upsert v2 into fresh baseline");

        // Compare every row in `blocks` and `block_fields` against the fresh baseline DB.
        let dump_blocks = |conn: &Connection| -> Vec<(String, i64, String)> {
            let mut stmt = conn
                .prepare(
                    "SELECT block_path, position, plain_text FROM blocks ORDER BY block_path ASC",
                )
                .expect("prepare dump blocks");
            stmt.query_map([], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)))
                .expect("query dump blocks")
                .collect::<Result<Vec<_>, _>>()
                .expect("collect dump blocks")
        };
        let dump_block_fields = |conn: &Connection| -> Vec<(String, i64, String, String)> {
            let mut stmt = conn
                .prepare(
                    "SELECT block_path, field_index, field_name, value_raw
                     FROM block_fields
                     ORDER BY block_path ASC, field_index ASC, arg_index ASC",
                )
                .expect("prepare dump block_fields");
            stmt.query_map([], |row| {
                Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?))
            })
            .expect("query dump block_fields")
            .collect::<Result<Vec<_>, _>>()
            .expect("collect dump block_fields")
        };
        assert_eq!(
            dump_blocks(index.connection_for_test()),
            dump_blocks(fresh_index.connection_for_test()),
            "large-entity diff blocks must match fresh insert byte-for-byte"
        );
        assert_eq!(
            dump_block_fields(index.connection_for_test()),
            dump_block_fields(fresh_index.connection_for_test()),
            "large-entity diff block_fields must match fresh insert byte-for-byte"
        );
        assert_eq!(
            index.get_stats().expect("diff stats"),
            fresh_index.get_stats().expect("fresh stats")
        );

        // FTS5 must reflect edited and appended markers while removing deleted block 10's marker.
        let edited_hits = index
            .list_entities(&EntityFilter {
                search_query: Some("marker-edited".to_owned()),
                ..EntityFilter::default()
            })
            .expect("search edited marker");
        assert_eq!(edited_hits.len(), 1);
        let deleted_hits = index
            .list_entities(&EntityFilter {
                search_query: Some("marker-base-010".to_owned()),
                ..EntityFilter::default()
            })
            .expect("search deleted marker");
        assert_eq!(deleted_hits, Vec::new());

        // v3: metadata-only timestamp change (unchanged FTS columns) must preserve FTS5 search.
        let v3_source = build_large_doc(161, Some(5), Some(10), "2026-12-30T10:10:00Z");
        let v3_file = parse_nom_base_str(&v3_source).expect("parse v3");
        index
            .upsert_entity(
                &path,
                &v3_file,
                &registry,
                FileStatSignature::default(),
                "sha256:v3",
            )
            .expect("upsert v3 with unchanged FTS");
        let still_found = index
            .list_entities(&EntityFilter {
                search_query: Some("marker-base-160".to_owned()),
                ..EntityFilter::default()
            })
            .expect("search appended marker after unchanged-FTS save");
        assert_eq!(still_found.len(), 1);

        drop(fresh_index);
        drop(index);
        let _ = fs::remove_dir_all(db_path.parent().expect("parent"));
        let _ = fs::remove_dir_all(fresh_db_path.parent().expect("fresh parent"));
    }

    #[test]
    fn staging_bulk_uses_ephemeral_pragmas_and_finalizes_to_delete_mode_cleanly() {
        let db_path = temp_index_path("staging-bulk-pragmas");
        let staging = VaultIndex::open_staging_bulk(&db_path).expect("open staging bulk");

        let journal_mode: String = staging
            .connection_for_test()
            .query_row("PRAGMA journal_mode", [], |row| row.get(0))
            .expect("read journal_mode");
        let locking_mode: String = staging
            .connection_for_test()
            .query_row("PRAGMA locking_mode", [], |row| row.get(0))
            .expect("read locking_mode");
        let synchronous: i64 = staging
            .connection_for_test()
            .query_row("PRAGMA synchronous", [], |row| row.get(0))
            .expect("read synchronous");
        let cache_size: i64 = staging
            .connection_for_test()
            .query_row("PRAGMA cache_size", [], |row| row.get(0))
            .expect("read cache_size");
        assert!(journal_mode.eq_ignore_ascii_case("off"));
        assert!(locking_mode.eq_ignore_ascii_case("exclusive"));
        assert_eq!(synchronous, 0);
        assert_eq!(cache_size, -4000);

        staging
            .finalize_for_rename()
            .expect("staging finalize must switch back to DELETE and sync cleanly");

        let reopened = VaultIndex::open(&db_path).expect("reopen finalized staging db");
        reopened
            .check_integrity()
            .expect("finalized staging db must pass integrity check");
        let writer_cache_size: i64 = reopened
            .connection_for_test()
            .query_row("PRAGMA cache_size", [], |row| row.get(0))
            .expect("read writer cache_size");
        let expected_writer_cache = if cfg!(target_os = "android") {
            -1500
        } else {
            -2000
        };
        assert_eq!(writer_cache_size, expected_writer_cache);

        let ro = ReadOnlyVaultIndex::open(&db_path).expect("open read-only index");
        let ro_cache_size: i64 = ro
            .inner
            .connection_for_test()
            .query_row("PRAGMA cache_size", [], |row| row.get(0))
            .expect("read ro cache_size");
        assert_eq!(ro_cache_size, -512);
        ro.shrink_memory();

        drop(ro);
        drop(reopened);
        let _ = fs::remove_dir_all(db_path.parent().expect("parent"));
    }

    #[test]
    fn list_entity_path_metadata_for_paths_and_single_pass_all_summaries_match() {
        let db_path = temp_index_path("path-metadata-and-single-pass");
        let mut index = VaultIndex::open(&db_path).expect("open index");
        let registry = CompiledRegistry::empty();

        for (id, rel, tag) in [
            ("4pAtH00001", "notes/Alpha.nom", "alpha"),
            ("4pAtH00002", "notes/Beta.nom", "beta"),
            ("4pAtH00003", "other/Gamma.nom", "gamma"),
        ] {
            let source = format!(
                "NOM 1.0.0\n\ndocument {id} 2026-12-30T10:00:00Z {{\n    tags \"{tag}\" \"shared\"\n}}\n"
            );
            let parsed = parse_nom_base_str(&source).expect("parse doc");
            let path = RelativeNomPath::parse(rel).expect("parse rel");
            index
                .upsert_entity(
                    &path,
                    &parsed,
                    &registry,
                    FileStatSignature::default(),
                    "sha256:meta",
                )
                .expect("upsert doc");
        }

        let subset = index
            .list_entity_path_metadata_for_paths(&[
                "notes/Alpha.nom",
                "other/Gamma.nom",
                "missing.nom",
            ])
            .expect("lookup subset metadata");
        assert_eq!(subset.len(), 2);
        assert!(subset.iter().any(|item| item.id == "4pAtH00001"));
        assert!(subset.iter().any(|item| item.id == "4pAtH00003"));

        let all = index.list_all_entities().expect("list all single pass");
        assert_eq!(all.len(), 3);
        for summary in &all {
            assert_eq!(summary.fields.len(), 1);
            assert_eq!(summary.fields[0].name, "tags");
            assert_eq!(summary.fields[0].arguments.len(), 2);
        }

        drop(index);
        let _ = fs::remove_dir_all(db_path.parent().expect("parent"));
    }
}
