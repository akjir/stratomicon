// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Universal, entity-blind disposable `SQLite` index layer (`INDEX_SCHEMA_VERSION = 5`)
//! with chunked `rayon` parallel single-pass Layer 1 `NOM Base 1.0.0` scanning, `FTS5` trigram
//! search, and incremental sync.

mod extract;
mod query;
mod schema;

use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};

use rayon::prelude::{IntoParallelRefIterator, ParallelIterator};
use rusqlite::{params, params_from_iter, Connection, OptionalExtension, Transaction};
use stratomicon_library::nom_base::FileNode;
use stratomicon_library::rewrite_relative_path_prefix;
use stratomicon_ruleset::CompiledRegistry;

use crate::error::CoreError;
use crate::nom::{BacklinkEntry, EntitySummary, IndexStats, OutgoingLinkEntry};
use crate::runtime::RelativeNomPath;

use self::extract::{parse_and_prepare_nom_file_for_index, prepare_entity_rows};
use self::query::{
    attach_fields_to_summaries, build_list_entities_query, collect_rows, folder_prefix_bounds,
    map_backlink_row, map_entity_summary_row, map_outgoing_link_row, query_count,
    query_directive_counts,
};
use self::schema::{
    compute_ruleset_fingerprint, discover_nom_files, wrap_sqlite_error, DiscoveredNomFile,
    InsertStatements, PreparedEntityRows, INDEX_BATCH_SIZE, INDEX_CONNECTION_PRAGMAS_SQL,
    INDEX_RESET_SQL, INDEX_SCHEMA_SQL, INDEX_SCHEMA_VERSION, RULESET_FINGERPRINT_META_KEY,
};

pub use self::schema::{
    EntityFilter, INDEX_FILE_NAME, MAX_INDEXED_BLOCK_FIELDS_PER_FILE, MAX_INDEXED_ENTITY_FIELDS,
    MAX_INDEXED_LINKS_PER_FILE, MAX_INDEXED_VALUE_BYTES, MAX_SEARCH_RESULTS, MAX_VAULT_FILES,
};

pub(crate) use self::schema::{EntityPathMetadata, FileStatSignature};

/// Existing `SQLite` stat state loaded for one relative `.nom` path during incremental sync.
struct IndexedPathState {
    id: String,
    stat: FileStatSignature,
}

/// Manages the local disposable `SQLite` cache for a single Stratomicon vault.
pub struct VaultIndex {
    connection: Connection,
    database_path: PathBuf,
}

impl VaultIndex {
    /// Opens or initializes the disposable `SQLite` index at `database_path`.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when the parent directory or `SQLite` schema cannot be initialized.
    pub fn open(database_path: PathBuf) -> Result<Self, CoreError> {
        if let Some(parent_directory) = database_path.parent() {
            fs::create_dir_all(parent_directory)?;
        }
        let connection = Connection::open(&database_path).map_err(wrap_sqlite_error)?;
        connection
            .execute_batch(INDEX_CONNECTION_PRAGMAS_SQL)
            .map_err(wrap_sqlite_error)?;
        initialize_index_schema(&connection)?;
        Ok(Self {
            connection,
            database_path,
        })
    }

    /// Opens an ephemeral in-memory `SQLite` connection used briefly as a swap placeholder when
    /// atomically replacing an on-disk database file during rebuilds.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::IndexFailure`] if `SQLite` cannot initialize an in-memory handle.
    pub(crate) fn open_in_memory() -> Result<Self, CoreError> {
        let connection = Connection::open_in_memory().map_err(wrap_sqlite_error)?;
        initialize_index_schema(&connection)?;
        Ok(Self {
            connection,
            database_path: PathBuf::new(),
        })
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
        let transaction = self.connection.transaction().map_err(wrap_sqlite_error)?;
        {
            let mut entity_stmt = transaction
                .prepare("UPDATE entities SET relative_path = ?1, title_plain = ?2 WHERE id = ?3")
                .map_err(wrap_sqlite_error)?;
            let mut fts_stmt = transaction
                .prepare(
                    "UPDATE entity_search_fts
                     SET relative_path = ?1, title_plain = ?2
                     WHERE rowid = (SELECT rowid FROM entities WHERE id = ?3)",
                )
                .map_err(wrap_sqlite_error)?;
            for (entity_id, new_relative_path) in updates {
                entity_stmt
                    .execute(params![
                        new_relative_path.as_str(),
                        new_relative_path.title(),
                        entity_id
                    ])
                    .map_err(wrap_sqlite_error)?;
                fts_stmt
                    .execute(params![
                        new_relative_path.as_str().to_lowercase(),
                        new_relative_path.title().to_lowercase(),
                        entity_id
                    ])
                    .map_err(wrap_sqlite_error)?;
            }
        }
        transaction.commit().map_err(wrap_sqlite_error)?;
        Ok(())
    }

    /// Returns the filesystem path of the active `SQLite` database file.
    #[must_use]
    pub fn database_path(&self) -> &Path {
        self.database_path.as_path()
    }

    /// Removes all indexed entities located directly or recursively inside `folder_prefix` using
    /// an exact B-tree prefix range on `UNIQUE(relative_path)`.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::IndexFailure`] if `SQLite` fails to delete matching rows.
    pub fn delete_entities_in_folder(&mut self, folder_prefix: &str) -> Result<usize, CoreError> {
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
        Ok(deleted)
    }

    /// Removes a single entity and its cascaded field, block, and link rows from the index.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::IndexFailure`] if `SQLite` fails to delete the rows.
    pub fn delete_entity(&mut self, entity_id: &str) -> Result<(), CoreError> {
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
        Ok(())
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

    /// Computes aggregate entity, per-directive, block, and link counts from the index.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::IndexFailure`] if the `SQLite` aggregation fails.
    pub fn get_stats(&self) -> Result<IndexStats, CoreError> {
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
            link_count,
        })
    }

    /// Lists all indexed entities up to [`MAX_VAULT_FILES`] for full vault snapshots without
    /// applying the [`MAX_SEARCH_RESULTS`] search cap.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::IndexFailure`] if the `SQLite` query fails.
    pub fn list_all_entities(&self) -> Result<Vec<EntitySummary>, CoreError> {
        let limit_i64 = i64::try_from(MAX_VAULT_FILES).unwrap_or(10_000);
        let mut statement = self
            .connection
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
        attach_fields_to_summaries(&self.connection, &mut summaries)?;
        Ok(summaries)
    }

    /// Lists or searches indexed entities matching `filter` (clamped to [`MAX_SEARCH_RESULTS`]).
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::IndexFailure`] if the `SQLite` query fails.
    pub fn list_entities(&self, filter: &EntityFilter) -> Result<Vec<EntitySummary>, CoreError> {
        let (sql_query, parameters) = build_list_entities_query(filter);
        let mut statement = self
            .connection
            .prepare(&sql_query)
            .map_err(wrap_sqlite_error)?;

        let rows = statement
            .query_map(params_from_iter(parameters), map_entity_summary_row)
            .map_err(wrap_sqlite_error)?;
        let mut summaries = collect_rows(rows)?;
        attach_fields_to_summaries(&self.connection, &mut summaries)?;
        Ok(summaries)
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

    /// Rebuilds the disposable `SQLite` cache completely from all `.nom` files under `vault_root`
    /// using chunked `rayon` parallel parsing so peak heap usage stays bounded at `O(INDEX_BATCH_SIZE)`.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when directory scanning or `SQLite` indexing fails.
    pub fn rebuild_from_vault_directory(
        &mut self,
        vault_root: &Path,
        registry: &CompiledRegistry,
    ) -> Result<IndexStats, CoreError> {
        let discovered = discover_nom_files(vault_root)?;
        let fingerprint = compute_ruleset_fingerprint(registry);

        let transaction = self.connection.transaction().map_err(wrap_sqlite_error)?;
        transaction
            .execute_batch(
                "DELETE FROM links;
                 DELETE FROM block_fields;
                 DELETE FROM blocks;
                 DELETE FROM entity_fields;
                 DELETE FROM entities;
                 DELETE FROM entity_search_fts;",
            )
            .map_err(wrap_sqlite_error)?;
        {
            let mut statements = InsertStatements::prepare(&transaction)?;
            let mut seen_ids = HashSet::with_capacity(discovered.len());
            for chunk in discovered.chunks(INDEX_BATCH_SIZE) {
                let batch = parse_chunk_in_parallel(chunk, registry);
                insert_rebuild_batch(&mut statements, &mut seen_ids, &batch)?;
            }
        }
        {
            let mut meta_statement = transaction
                .prepare("INSERT OR REPLACE INTO index_meta (key, value) VALUES (?1, ?2)")
                .map_err(wrap_sqlite_error)?;
            meta_statement
                .execute(params![RULESET_FINGERPRINT_META_KEY, fingerprint])
                .map_err(wrap_sqlite_error)?;
        }
        transaction.commit().map_err(wrap_sqlite_error)?;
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
    pub fn sync_from_vault_directory(
        &mut self,
        vault_root: &Path,
        registry: &CompiledRegistry,
    ) -> Result<IndexStats, CoreError> {
        let fingerprint = compute_ruleset_fingerprint(registry);
        let stored_fingerprint = self.read_meta(RULESET_FINGERPRINT_META_KEY)?;
        if stored_fingerprint.as_deref() != Some(fingerprint.as_str()) {
            return self.rebuild_from_vault_directory(vault_root, registry);
        }

        let discovered = discover_nom_files(vault_root)?;
        let indexed_by_path = self.load_indexed_path_states()?;
        let (unchanged_ids, to_parse, removed_ids) =
            partition_incremental_changes(&discovered, &indexed_by_path);

        if to_parse.is_empty() && removed_ids.is_empty() {
            return self.get_stats();
        }

        let transaction = self.connection.transaction().map_err(wrap_sqlite_error)?;
        delete_entity_ids_in_tx(&transaction, &removed_ids)?;
        {
            let mut delete_statement = transaction
                .prepare("DELETE FROM entities WHERE id = ?1")
                .map_err(wrap_sqlite_error)?;
            let mut statements = InsertStatements::prepare(&transaction)?;
            let mut inserted_ids: HashSet<String> = HashSet::with_capacity(to_parse.len());
            for chunk in to_parse.chunks(INDEX_BATCH_SIZE) {
                let batch = parse_incremental_chunk_in_parallel(chunk, registry);
                insert_incremental_batch(
                    &mut delete_statement,
                    &mut statements,
                    &indexed_by_path,
                    &unchanged_ids,
                    &mut inserted_ids,
                    &batch,
                )?;
            }
        }
        transaction.commit().map_err(wrap_sqlite_error)?;
        self.get_stats()
    }

    /// Releases unused `SQLite` page cache memory and passively checkpoints WAL frames.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::IndexFailure`] when `SQLite` fails to run memory trim pragmas.
    pub(crate) fn trim_memory(&mut self) -> Result<(), CoreError> {
        self.connection
            .execute_batch("PRAGMA wal_checkpoint(PASSIVE); PRAGMA shrink_memory;")
            .map_err(wrap_sqlite_error)
    }

    /// Updates an indexed entity's `relative_path`, `title_plain`, and file stat signature in place
    /// without deleting and re-inserting its fields, blocks, or links.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::IndexFailure`] if `SQLite` fails to update the row.
    pub(crate) fn update_entity_path(
        &mut self,
        entity_id: &str,
        new_relative_path: &RelativeNomPath,
        stat: FileStatSignature,
    ) -> Result<(), CoreError> {
        let transaction = self.connection.transaction().map_err(wrap_sqlite_error)?;
        {
            let mut statement = transaction
                .prepare(
                    "UPDATE entities
                     SET relative_path = ?1, title_plain = ?2, file_mtime_ns = ?3, file_size_bytes = ?4
                     WHERE id = ?5",
                )
                .map_err(wrap_sqlite_error)?;
            statement
                .execute(params![
                    new_relative_path.as_str(),
                    new_relative_path.title(),
                    stat.mtime_ns,
                    stat.size_bytes,
                    entity_id
                ])
                .map_err(wrap_sqlite_error)?;
            let mut fts_stmt = transaction
                .prepare(
                    "UPDATE entity_search_fts
                     SET relative_path = ?1, title_plain = ?2
                     WHERE rowid = (SELECT rowid FROM entities WHERE id = ?3)",
                )
                .map_err(wrap_sqlite_error)?;
            fts_stmt
                .execute(params![
                    new_relative_path.as_str().to_lowercase(),
                    new_relative_path.title().to_lowercase(),
                    entity_id
                ])
                .map_err(wrap_sqlite_error)?;
        }
        transaction.commit().map_err(wrap_sqlite_error)?;
        Ok(())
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
    ) -> Result<(), CoreError> {
        let prepared = prepare_entity_rows(relative_path, file, registry, stat);
        let transaction = self.connection.transaction().map_err(wrap_sqlite_error)?;
        {
            let mut delete_statement = transaction
                .prepare("DELETE FROM entities WHERE id = ?1")
                .map_err(wrap_sqlite_error)?;
            delete_statement
                .execute(params![prepared.id])
                .map_err(wrap_sqlite_error)?;
        }
        {
            let mut statements = InsertStatements::prepare(&transaction)?;
            statements.insert_prepared(&prepared)?;
        }
        transaction.commit().map_err(wrap_sqlite_error)?;
        Ok(())
    }

    /// Checkpoints WAL frames into the main database file and switches back to `DELETE` journal mode
    /// before closing so the `.sqlite3` file can be atomically renamed onto the live index path.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::IndexFailure`] when checkpointing or closing WAL mode fails.
    pub(crate) fn finalize_for_rename(self) -> Result<(), CoreError> {
        self.connection
            .execute_batch("PRAGMA wal_checkpoint(TRUNCATE); PRAGMA journal_mode = DELETE;")
            .map_err(wrap_sqlite_error)?;
        drop(self.connection);
        Ok(())
    }

    /// Loads `(relative_path -> (id, stat))` for all currently indexed entities.
    fn load_indexed_path_states(&self) -> Result<HashMap<String, IndexedPathState>, CoreError> {
        let mut statement = self
            .connection
            .prepare("SELECT id, relative_path, file_mtime_ns, file_size_bytes FROM entities")
            .map_err(wrap_sqlite_error)?;
        let rows = statement
            .query_map([], |row| {
                Ok((
                    row.get::<_, String>(1)?,
                    IndexedPathState {
                        id: row.get(0)?,
                        stat: FileStatSignature {
                            mtime_ns: row.get(2)?,
                            size_bytes: row.get(3)?,
                        },
                    },
                ))
            })
            .map_err(wrap_sqlite_error)?;
        let mut map = HashMap::new();
        for pair in collect_rows(rows)? {
            map.insert(pair.0, pair.1);
        }
        Ok(map)
    }

    /// Reads one value from `index_meta` by key.
    fn read_meta(&self, key: &str) -> Result<Option<String>, CoreError> {
        let mut statement = self
            .connection
            .prepare("SELECT value FROM index_meta WHERE key = ?1")
            .map_err(wrap_sqlite_error)?;
        statement
            .query_row(params![key], |row| row.get(0))
            .optional()
            .map_err(wrap_sqlite_error)
    }
}

/// Inserts one incremental parallel-parsed batch into the active transaction without retaining
/// earlier batches in memory.
fn insert_incremental_batch(
    delete_statement: &mut rusqlite::Statement<'_>,
    statements: &mut InsertStatements<'_>,
    indexed_by_path: &HashMap<String, IndexedPathState>,
    unchanged_ids: &HashSet<String>,
    inserted_ids: &mut HashSet<String>,
    batch: &[(String, Option<PreparedEntityRows>)],
) -> Result<(), CoreError> {
    for (disk_path, maybe_prepared) in batch {
        if let Some(previous) = indexed_by_path.get(disk_path) {
            delete_statement
                .execute(params![previous.id])
                .map_err(wrap_sqlite_error)?;
        }
        let Some(prepared) = maybe_prepared else {
            continue;
        };
        if unchanged_ids.contains(&prepared.id) || !inserted_ids.insert(prepared.id.clone()) {
            continue;
        }
        delete_statement
            .execute(params![prepared.id])
            .map_err(wrap_sqlite_error)?;
        statements.insert_prepared(prepared)?;
    }
    Ok(())
}

/// Inserts one full-rebuild parallel-parsed batch into the active transaction, deduplicating entity IDs.
fn insert_rebuild_batch(
    statements: &mut InsertStatements<'_>,
    seen_ids: &mut HashSet<String>,
    batch: &[Option<PreparedEntityRows>],
) -> Result<(), CoreError> {
    for maybe_record in batch {
        let Some(record) = maybe_record else {
            continue;
        };
        if seen_ids.insert(record.id.clone()) {
            statements.insert_prepared(record)?;
        }
    }
    Ok(())
}

/// Parses one bounded slice of discovered `.nom` files in parallel (capped at 4 worker threads on Android).
fn parse_chunk_in_parallel(
    chunk: &[DiscoveredNomFile],
    registry: &CompiledRegistry,
) -> Vec<Option<PreparedEntityRows>> {
    run_bounded_parallel(|| {
        chunk
            .par_iter()
            .map(|entry| parse_and_prepare_nom_file_for_index(entry, registry))
            .collect()
    })
}

/// Parses one bounded incremental-update slice of `.nom` files in parallel.
fn parse_incremental_chunk_in_parallel(
    chunk: &[&DiscoveredNomFile],
    registry: &CompiledRegistry,
) -> Vec<(String, Option<PreparedEntityRows>)> {
    run_bounded_parallel(|| {
        chunk
            .par_iter()
            .map(|entry| {
                (
                    entry.relative_path.as_str().to_owned(),
                    parse_and_prepare_nom_file_for_index(entry, registry),
                )
            })
            .collect()
    })
}

/// Executes `work` on a 4-thread capped `rayon` pool on Android to bound mobile RSS and CPU spikes.
#[cfg(target_os = "android")]
fn run_bounded_parallel<R: Send>(work: impl FnOnce() -> R + Send) -> R {
    use std::sync::OnceLock;

    static ANDROID_POOL: OnceLock<Option<rayon::ThreadPool>> = OnceLock::new();
    let pool =
        ANDROID_POOL.get_or_init(|| rayon::ThreadPoolBuilder::new().num_threads(4).build().ok());
    match pool {
        Some(bounded) => bounded.install(work),
        None => work(),
    }
}

/// Executes `work` on `rayon`'s global work-stealing thread pool on desktop platforms.
#[cfg(not(target_os = "android"))]
fn run_bounded_parallel<R: Send>(work: impl FnOnce() -> R + Send) -> R {
    work()
}

/// Deletes a slice of entity IDs inside an open `SQLite` transaction.
fn delete_entity_ids_in_tx(
    transaction: &Transaction<'_>,
    entity_ids: &[String],
) -> Result<(), CoreError> {
    if entity_ids.is_empty() {
        return Ok(());
    }
    let mut statement = transaction
        .prepare("DELETE FROM entities WHERE id = ?1")
        .map_err(wrap_sqlite_error)?;
    for entity_id in entity_ids {
        statement
            .execute(params![entity_id])
            .map_err(wrap_sqlite_error)?;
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
        .execute_batch(INDEX_SCHEMA_SQL)
        .map_err(wrap_sqlite_error)?;
    if user_version != INDEX_SCHEMA_VERSION {
        connection
            .pragma_update(None, "user_version", INDEX_SCHEMA_VERSION)
            .map_err(wrap_sqlite_error)?;
    }
    Ok(())
}

/// Partitions discovered `.nom` files against indexed rows into `(unchanged_ids, to_parse, removed_ids)`.
fn partition_incremental_changes<'a>(
    discovered: &'a [DiscoveredNomFile],
    indexed_by_path: &HashMap<String, IndexedPathState>,
) -> (HashSet<String>, Vec<&'a DiscoveredNomFile>, Vec<String>) {
    let mut discovered_paths: HashSet<&str> = HashSet::with_capacity(discovered.len());
    let mut unchanged_ids: HashSet<String> = HashSet::with_capacity(discovered.len());
    let mut to_parse: Vec<&'a DiscoveredNomFile> = Vec::new();

    for entry in discovered {
        let relative = entry.relative_path.as_str();
        discovered_paths.insert(relative);
        let unchanged = indexed_by_path.get(relative).filter(|indexed| {
            indexed.stat.size_bytes > 0
                && indexed.stat.size_bytes == entry.stat.size_bytes
                && indexed.stat.mtime_ns == entry.stat.mtime_ns
        });
        if let Some(existing) = unchanged {
            unchanged_ids.insert(existing.id.clone());
        } else {
            to_parse.push(entry);
        }
    }

    let mut removed_ids = Vec::new();
    for (indexed_path, state) in indexed_by_path {
        if !discovered_paths.contains(indexed_path.as_str()) {
            removed_ids.push(state.id.clone());
        }
    }
    (unchanged_ids, to_parse, removed_ids)
}

#[cfg(test)]
mod tests {
    use std::time::{SystemTime, UNIX_EPOCH};

    use stratomicon_library::nom_base::parse_nom_base_str;
    use stratomicon_ruleset::{compile, RulesetInput, RulesetOrigin};

    use crate::nom::LinkKind;

    use super::*;

    fn temp_index_path(tag: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_or(0, |duration| duration.as_nanos());
        std::env::temp_dir()
            .join(format!("stratomicon-index-{tag}-{nanos}"))
            .join(INDEX_FILE_NAME)
    }

    #[test]
    fn universal_sqlite_index_queries_custom_plugin_entities_fields_blocks_and_field_ref_backlinks()
    {
        let db_path = temp_index_path("universal");
        let mut index = VaultIndex::open(db_path.clone()).expect("open sqlite v4");

        let ruleset_ast = parse_nom_base_str(
            r"NOM 1.0.0

ruleset 9aCmErS001 2026-12-06T00:00:00Z {
    ruleset_spec 0.5.0
    version 0.1.0
    namespace acme

    entity_rule ent-board 2026-12-06T00:00:00Z {
        directive acme_board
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

acme_board 4bOaRd0001 2026-12-06T12:00:00Z {
    tags "roadmap" "q4"

    acme_card c1 2026-12-06T12:00:00Z {
        state open
        summary "Ship universal index"
    }
}
"#,
        )
        .expect("root board parse");
        let child_board = parse_nom_base_str(
            r#"NOM 1.0.0

acme_board 5bOaRd0002 2026-12-06T12:00:00Z {
    parent_board 4bOaRd0001

    acme_card c2 2026-12-06T12:00:00Z {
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
            )
            .expect("upsert root");
        index
            .upsert_entity(
                &child_path,
                &child_board,
                &registry,
                FileStatSignature::default(),
            )
            .expect("upsert child");

        let stats = index.get_stats().expect("stats");
        assert_eq!(stats.entity_count, 2);
        assert_eq!(stats.entity_counts_by_directive.get("acme_board"), Some(&2));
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
                block_directive: Some("acme_card".to_owned()),
                block_field_name: Some("state".to_owned()),
                block_field_value: Some("OPEN".to_owned()),
                directive: Some("acme_board".to_owned()),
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
        let mut index = VaultIndex::open(db_path.clone()).expect("open sqlite v4");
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
                .upsert_entity(&relative, &file, &registry, FileStatSignature::default())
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
        let mut index = VaultIndex::open(db_path.clone()).expect("open sqlite v5");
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
            .upsert_entity(&alpha_path, &alpha, &registry, FileStatSignature::default())
            .expect("upsert alpha");
        index
            .upsert_entity(&beta_path, &beta, &registry, FileStatSignature::default())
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
        assert!(search(&index, "q4 operator").is_empty());

        // Path rename updates FTS5 in place.
        let renamed_path = RelativeNomPath::parse("archive/LaunchPlan.nom").expect("renamed path");
        index
            .update_entity_path("4fTsAlPh01", &renamed_path, FileStatSignature::default())
            .expect("update path");
        assert!(search(&index, "ctatl").is_empty());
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
        assert!(search(&index, "launchplan").is_empty());
        assert_eq!(search(&index, "backlog"), vec!["5fTsBeTa02"]);

        // trim_memory succeeds cleanly on active database.
        index.trim_memory().expect("trim_memory must succeed");

        let _ = fs::remove_dir_all(db_path.parent().expect("parent"));
    }
}
