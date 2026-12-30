// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Low-level `SQLite` v7 index connection and transaction layer ([`VaultIndex`]).

use std::collections::BTreeMap;
use std::ffi::OsString;
use std::fs;
use std::io::{Error as IoError, ErrorKind};
use std::path::{Path, PathBuf};
use std::sync::{Mutex, MutexGuard};
use std::time::Duration;

use rusqlite::{params, params_from_iter, Connection, ErrorCode, OpenFlags, OptionalExtension};
use stratomicon_library::nom_base::FileNode;
use stratomicon_library::{rewrite_relative_path_prefix, PathExclusionSet};
use stratomicon_ruleset::{CompiledRegistry, ValidationReport};

use crate::error::CoreError;
use crate::fs_util::{is_symlink_or_reparse_point, open_regular_file_nofollow, FileStatSignature};
use crate::index_health::IndexHealthStatus;
use crate::nom::{BacklinkEntry, EntitySummary, IndexStats, OutgoingLinkEntry};
use crate::query_engine::{QueryResult, VaultQuery};
use crate::runtime::RelativeNomPath;
use crate::storage::file_tags::{
    PreparedVaultFileTags, VaultFileTagDetail, VaultFileTagFilter, VaultFileTagsListing,
};

use super::extract::prepare_entity_rows_with_validation;
use super::file_tags_index::{
    delete_vault_file_tags_on_connection, delete_vault_file_tags_under_folder_on_connection,
    find_image_paths_referencing_sidecar, query_vault_file_tags_by_path,
    query_vault_file_tags_listing, rename_vault_file_tags_folder_on_connection,
    upsert_vault_file_tags_on_connection, validate_lookup_relative_path,
};
use super::fingerprint::compute_ruleset_fingerprint;
use super::graph::{
    query_link_graph, GraphQueryCaches, LinkGraph, LinkGraphRequest, VaultGraphTotals,
};
use super::query::{
    attach_fields_to_summaries, build_count_entities_query, build_list_entities_query,
    collect_rows, folder_prefix_bounds, map_backlink_row, map_entity_summary_row,
    map_outgoing_link_row, query_count, query_directive_counts, validate_entity_filter,
};
use super::query_engine_exec::execute_vault_query_on_connection;
use super::schema::{
    encode_offset_cursor, ensure_safe_internal_metadata_dir, register_unicode_lower_function,
    resolve_pagination_offset, wrap_sqlite_error, EntityFilter, EntityPage, EntityPathMetadata,
    InsertStatements, PreparedEntityRows, ReadSnapshotGuard, EXCLUSION_FINGERPRINT_META_KEY,
    INDEX_CONNECTION_PRAGMAS_SQL, INDEX_READ_ONLY_PRAGMAS_SQL, INDEX_RESET_SQL,
    INDEX_SCHEMA_VERSION, INDEX_SECONDARY_INDEXES_SQL, INDEX_TABLES_SQL, MAX_SEARCH_RESULTS,
    MAX_VAULT_FILES, RULESET_FINGERPRINT_META_KEY,
};
use super::sync::{
    rebuild_connection_from_vault_directory, rebuild_staging_bulk_from_vault_directory,
    sync_connection_from_vault_directory,
};

/// Default `SQLite` busy wait timeout (milliseconds) restored after non-blocking WAL checkpoints.
const INDEX_BUSY_TIMEOUT_MS: u64 = 5_000;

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

    /// Lists lightweight `(relative_path, id, directive)` metadata for indexed `.nom` entities
    /// nested under `folder_prefix` using the `UNIQUE(relative_path)` B-tree range index.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::IndexFailure`] if the `SQLite` query fails.
    pub(crate) fn list_entity_path_metadata_in_folder(
        &self,
        folder_prefix: &str,
    ) -> Result<Vec<EntityPathMetadata>, CoreError> {
        self.inner
            .list_entity_path_metadata_in_folder(folder_prefix)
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

/// Manages the local disposable `SQLite` cache for a single Stratomicon vault.
pub struct VaultIndex {
    connection: Connection,
    graph_totals_cache: Mutex<Option<(i64, VaultGraphTotals)>>,
    stats_cache: Mutex<Option<(i64, IndexStats)>>,
}

impl VaultIndex {
    /// Wraps an initialized `SQLite` [`Connection`] with empty write-invalidated caches.
    #[must_use]
    fn from_connection(connection: Connection) -> Self {
        Self {
            connection,
            graph_totals_cache: Mutex::new(None),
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

    /// Opens a fresh staging `SQLite` database with tables, `FTS5`, and delete trigger only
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
            .execute_batch(INDEX_CONNECTION_PRAGMAS_SQL)
            .map_err(wrap_sqlite_error)?;
        register_unicode_lower_function(&connection)?;
        connection
            .execute_batch(INDEX_TABLES_SQL)
            .map_err(wrap_sqlite_error)?;
        connection
            .pragma_update(None, "user_version", INDEX_SCHEMA_VERSION)
            .map_err(wrap_sqlite_error)?;
        Ok(Self::from_connection(connection))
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
    ) -> Result<IndexStats, CoreError> {
        self.invalidate_caches();
        rebuild_staging_bulk_from_vault_directory(
            &mut self.connection,
            vault_root,
            registry,
            exclusions,
        )?;
        self.invalidate_caches();
        self.get_stats()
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
            *entity_counts_by_directive
                .entry(summary.directive.clone())
                .or_insert(0) += 1;
        }
        let block_count = query_count(&self.connection, "SELECT COUNT(*) FROM blocks")?;
        let link_count = query_count(&self.connection, "SELECT COUNT(*) FROM links")?;
        let broken_link_count = query_count(
            &self.connection,
            "SELECT COUNT(*) FROM links l
             LEFT JOIN entities e ON e.id = l.target_entity_id
             WHERE e.id IS NULL",
        )?;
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
    /// (`total_count`, `has_more`, `next_offset`, `next_cursor`).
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

        let snapshot = ReadSnapshotGuard::begin(&self.connection)?;
        let (count_sql, count_params) = build_count_entities_query(filter);
        let mut count_statement = self
            .connection
            .prepare(&count_sql)
            .map_err(wrap_sqlite_error)?;
        let total_i64: i64 = count_statement
            .query_row(params_from_iter(count_params), |row| row.get(0))
            .map_err(wrap_sqlite_error)?;
        let total_count = usize::try_from(total_i64).unwrap_or(0);

        if effective_offset >= total_count {
            snapshot.finish()?;
            return Ok(EntityPage {
                has_more: false,
                items: Vec::new(),
                limit: effective_limit,
                next_cursor: None,
                next_offset: None,
                offset: effective_offset,
                total_count,
            });
        }

        let (sql_query, parameters) =
            build_list_entities_query(filter, effective_limit, effective_offset);
        let mut statement = self
            .connection
            .prepare(&sql_query)
            .map_err(wrap_sqlite_error)?;
        let rows = statement
            .query_map(params_from_iter(parameters), map_entity_summary_row)
            .map_err(wrap_sqlite_error)?;
        let mut items = collect_rows(rows)?;
        attach_fields_to_summaries(&self.connection, &mut items)?;
        snapshot.finish()?;

        let end_offset = effective_offset.saturating_add(items.len());
        let has_more = end_offset < total_count;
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
    ) -> Result<IndexStats, CoreError> {
        self.invalidate_caches();
        rebuild_connection_from_vault_directory(
            &mut self.connection,
            vault_root,
            registry,
            exclusions,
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
    ) -> Result<IndexStats, CoreError> {
        let (stats, _) =
            self.sync_from_vault_directory_reporting_changes(vault_root, registry, exclusions)?;
        Ok(stats)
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
    ) -> Result<(IndexStats, bool), CoreError> {
        let changed = match sync_connection_from_vault_directory(
            &mut self.connection,
            vault_root,
            registry,
            exclusions,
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

    /// Shared single-entity atomic delete-and-insert helper invalidating cached aggregates.
    fn upsert_prepared_entity_inner(
        &mut self,
        prepared: &PreparedEntityRows,
        replaced_entity_id: Option<&str>,
    ) -> Result<(), CoreError> {
        self.invalidate_caches();
        let transaction = self.connection.transaction().map_err(wrap_sqlite_error)?;
        {
            let mut delete_statement = transaction
                .prepare(
                    "DELETE FROM entities
                     WHERE id = ?1 OR relative_path = ?2 OR (?3 IS NOT NULL AND id = ?3)",
                )
                .map_err(wrap_sqlite_error)?;
            delete_statement
                .execute(params![
                    prepared.id,
                    prepared.relative_path,
                    replaced_entity_id
                ])
                .map_err(wrap_sqlite_error)?;
        }
        {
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

    /// Checkpoints WAL frames into the main database file and switches back to `DELETE` journal mode
    /// before closing so the `.sqlite3` file can be atomically renamed onto the live index path.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::IndexFailure`] when checkpointing or closing WAL mode fails.
    pub(crate) fn finalize_for_rename(self) -> Result<(), CoreError> {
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

/// Fetches all indexed entities up to [`MAX_VAULT_FILES`] ordered deterministically and attaches
/// their direct `entity_fields` inside the caller's active read snapshot.
fn query_all_entity_summaries(connection: &Connection) -> Result<Vec<EntitySummary>, CoreError> {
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
    let mut summaries = collect_rows(rows)?;
    attach_fields_to_summaries(connection, &mut summaries)?;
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
            )
            .expect("rebuild from disk");
        assert_parity(&index, &read_only, "after rebuild");
        assert_eq!(index.get_stats().expect("stats").entity_count, 1);

        drop(read_only);
        drop(index);
        let _ = fs::remove_dir_all(&vault_root);
    }
}
