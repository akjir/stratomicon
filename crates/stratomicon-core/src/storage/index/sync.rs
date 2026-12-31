// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Chunked `rayon` parallel rebuilds, two-pass incremental synchronization, and change partitioning
//! for the disposable `SQLite` vault index.

use std::collections::{HashMap, HashSet};
use std::path::Path;
use std::sync::mpsc::sync_channel;
use std::thread;

use rayon::prelude::{IntoParallelRefIterator, ParallelIterator};
use rusqlite::{params, Connection, OptionalExtension, Transaction};
use stratomicon_library::PathExclusionSet;
use stratomicon_ruleset::CompiledRegistry;

use crate::error::CoreError;
use crate::fs_util::FileStatSignature;

use super::extract::parse_and_prepare_nom_file_for_index;
use super::file_tags_index::{
    rebuild_vault_file_tags_from_discovered_in_tx, sync_vault_file_tags_from_discovered_in_tx,
};
use super::fingerprint::compute_ruleset_fingerprint;
use super::query::collect_rows;
use super::schema::{
    discover_vault_entries, run_bounded_parallel, wrap_sqlite_error, DiscoveredNomFile,
    InsertStatements, PreparedEntityRows, EXCLUSION_FINGERPRINT_META_KEY, INDEX_BATCH_SIZE,
    INDEX_DELETE_TRIGGER_SQL, INDEX_DROP_SECONDARY_INDEXES_SQL, INDEX_SECONDARY_INDEXES_SQL,
    RULESET_FINGERPRINT_META_KEY,
};

/// `RAII` guard suspending `SQLite` `PRAGMA foreign_keys` outside a bulk rebuild transaction and
/// unconditionally restoring `PRAGMA foreign_keys = ON` on drop or explicit completion.
struct ForeignKeysOffGuard<'conn> {
    active: bool,
    connection: &'conn mut Connection,
}

impl<'conn> ForeignKeysOffGuard<'conn> {
    /// Disables `PRAGMA foreign_keys` on `connection` (must be invoked outside any transaction).
    fn new(connection: &'conn mut Connection) -> Result<Self, CoreError> {
        connection
            .execute_batch("PRAGMA foreign_keys = OFF;")
            .map_err(wrap_sqlite_error)?;
        Ok(Self {
            active: true,
            connection,
        })
    }

    /// Borrows the wrapped `SQLite` connection mutably while foreign-key checks are suspended.
    fn connection_mut(&mut self) -> &mut Connection {
        self.connection
    }

    /// Explicitly restores `PRAGMA foreign_keys = ON` and disarms the `Drop` fallback.
    fn restore(mut self) -> Result<(), CoreError> {
        self.active = false;
        self.connection
            .execute_batch("PRAGMA foreign_keys = ON;")
            .map_err(wrap_sqlite_error)
    }
}

impl Drop for ForeignKeysOffGuard<'_> {
    fn drop(&mut self) {
        if self.active {
            self.active = false;
            let _ = self.connection.execute_batch("PRAGMA foreign_keys = ON;");
        }
    }
}

/// Existing `SQLite` stat state loaded for one relative `.nom` path during incremental sync.
struct IndexedPathState {
    id: String,
    stat: FileStatSignature,
}

/// Partitioned incremental diff separating unchanged entity IDs/paths, paths to re-parse, and
/// stale IDs to delete prior to insertion.
struct IncrementalPartition<'a> {
    stale_ids: Vec<String>,
    to_parse: Vec<&'a DiscoveredNomFile>,
    unchanged_ids: HashSet<String>,
    unchanged_paths: HashSet<String>,
}

/// Bulk-populates a fresh staging `SQLite` database (opened with tables only, zero secondary
/// indexes) in one transaction with `PRAGMA foreign_keys = OFF` and pipelined `rayon` chunk
/// parsing, then builds all 31 secondary B-tree indexes and runs `ANALYZE`.
pub(super) fn rebuild_staging_bulk_from_vault_directory(
    connection: &mut Connection,
    vault_root: &Path,
    registry: &CompiledRegistry,
    exclusions: &PathExclusionSet,
) -> Result<(), CoreError> {
    let discovered = discover_vault_entries(vault_root, exclusions)?;
    let fingerprint = compute_ruleset_fingerprint(registry);

    let mut fk_guard = ForeignKeysOffGuard::new(connection)?;
    {
        let transaction = fk_guard
            .connection_mut()
            .transaction()
            .map_err(wrap_sqlite_error)?;
        {
            let mut statements = InsertStatements::prepare(&transaction)?;
            insert_discovered_nom_pipelined(&mut statements, &discovered.nom_files, registry)?;
        }
        rebuild_vault_file_tags_from_discovered_in_tx(&transaction, &discovered.images)?;
        write_rebuild_meta_in_tx(&transaction, &fingerprint, exclusions)?;
        // Build all 31 secondary B-tree indexes in optimal bulk-sorted passes inside the same
        // transaction to avoid 31 separate WAL commits and sqlite_master rewrites.
        transaction
            .execute_batch(INDEX_SECONDARY_INDEXES_SQL)
            .map_err(wrap_sqlite_error)?;
        transaction.commit().map_err(wrap_sqlite_error)?;
    }
    fk_guard
        .connection_mut()
        .execute_batch("PRAGMA analysis_limit = 400; ANALYZE;")
        .map_err(wrap_sqlite_error)?;
    fk_guard.restore()?;
    Ok(())
}

/// Rebuilds the disposable `SQLite` cache completely from all `.nom` files under `vault_root`
/// with `PRAGMA foreign_keys = OFF`, dropped secondary indexes during bulk insert, and pipelined
/// `rayon` chunk parsing so peak heap stays bounded to at most 2 chunks in flight.
pub(super) fn rebuild_connection_from_vault_directory(
    connection: &mut Connection,
    vault_root: &Path,
    registry: &CompiledRegistry,
    exclusions: &PathExclusionSet,
) -> Result<(), CoreError> {
    let discovered = discover_vault_entries(vault_root, exclusions)?;
    let fingerprint = compute_ruleset_fingerprint(registry);

    let mut fk_guard = ForeignKeysOffGuard::new(connection)?;
    {
        let transaction = fk_guard
            .connection_mut()
            .transaction()
            .map_err(wrap_sqlite_error)?;
        transaction
            .execute_batch(INDEX_DROP_SECONDARY_INDEXES_SQL)
            .map_err(wrap_sqlite_error)?;
        transaction
            .execute_batch(
                "DROP TRIGGER IF EXISTS trg_entities_after_delete;
                 DELETE FROM entity_diagnostics;
                 DELETE FROM links;
                 DELETE FROM block_fields;
                 DELETE FROM blocks;
                 DELETE FROM entity_fields;
                 DELETE FROM entities;
                 DELETE FROM entity_search_fts;",
            )
            .map_err(wrap_sqlite_error)?;
        transaction
            .execute_batch(INDEX_DELETE_TRIGGER_SQL)
            .map_err(wrap_sqlite_error)?;
        {
            let mut statements = InsertStatements::prepare(&transaction)?;
            insert_discovered_nom_pipelined(&mut statements, &discovered.nom_files, registry)?;
        }
        rebuild_vault_file_tags_from_discovered_in_tx(&transaction, &discovered.images)?;
        write_rebuild_meta_in_tx(&transaction, &fingerprint, exclusions)?;
        // Build all 31 secondary B-tree indexes in bulk-sorted passes inside the same atomic
        // transaction so concurrent WAL readers never observe unindexed tables.
        transaction
            .execute_batch(INDEX_SECONDARY_INDEXES_SQL)
            .map_err(wrap_sqlite_error)?;
        transaction.commit().map_err(wrap_sqlite_error)?;
    }
    // Bounded query-planner statistics allow SQLite to pick selective covering indexes over table scans.
    fk_guard
        .connection_mut()
        .execute_batch("PRAGMA analysis_limit = 400; ANALYZE;")
        .map_err(wrap_sqlite_error)?;
    fk_guard.restore()?;
    Ok(())
}

/// Incrementally synchronizes `connection` against `vault_root`, deleting all stale/replaced
/// entity rows in Pass 1 before inserting freshly parsed batches in Pass 2 so file moves or swaps
/// (`b.nom -> a.nom` or `a.nom <-> b.nom`) never delete a newly inserted row.
///
/// Returns `Ok(true)` when a full rebuild or incremental index update mutated `SQLite`, or
/// `Ok(false)` when every discovered `.nom` file already matched stored metadata.
pub(super) fn sync_connection_from_vault_directory(
    connection: &mut Connection,
    vault_root: &Path,
    registry: &CompiledRegistry,
    exclusions: &PathExclusionSet,
) -> Result<bool, CoreError> {
    let fingerprint = compute_ruleset_fingerprint(registry);
    let stored_fingerprint = read_meta(connection, RULESET_FINGERPRINT_META_KEY)?;
    if stored_fingerprint.as_deref() != Some(fingerprint.as_str()) {
        rebuild_connection_from_vault_directory(connection, vault_root, registry, exclusions)?;
        return Ok(true);
    }

    let stored_exclusion_fingerprint = read_meta(connection, EXCLUSION_FINGERPRINT_META_KEY)?;
    let exclusion_fingerprint_changed = match stored_exclusion_fingerprint.as_deref() {
        Some(stored) => stored != exclusions.fingerprint(),
        None => !exclusions.is_empty(),
    };

    let (discovered_result, indexed_result) = thread::scope(|scope| {
        let discover_handle = scope.spawn(move || discover_vault_entries(vault_root, exclusions));
        let indexed_res = load_indexed_path_states(connection);
        let discovered_res = match discover_handle.join() {
            Ok(result) => result,
            Err(_) => discover_vault_entries(vault_root, exclusions),
        };
        (discovered_res, indexed_res)
    });
    let discovered = discovered_result?;
    let indexed_by_path = indexed_result?;
    let partition = partition_incremental_changes(&discovered.nom_files, &indexed_by_path);

    let nom_changed = !partition.to_parse.is_empty()
        || !partition.stale_ids.is_empty()
        || exclusion_fingerprint_changed;

    let transaction = connection.transaction().map_err(wrap_sqlite_error)?;
    if nom_changed {
        // Pass 1: remove every deleted, excluded, or modified path's previous row before inserting replacements.
        delete_entity_ids_in_tx(&transaction, &partition.stale_ids)?;
        // Pass 2: parse changed/added files in bounded parallel chunks and insert non-colliding entities.
        {
            let mut statements = InsertStatements::prepare(&transaction)?;
            insert_incremental_nom_pipelined(
                &mut statements,
                &partition.to_parse,
                &partition.unchanged_ids,
                &partition.unchanged_paths,
                registry,
            )?;
        }
        if exclusion_fingerprint_changed || stored_exclusion_fingerprint.is_none() {
            let mut meta_statement = transaction
                .prepare("INSERT OR REPLACE INTO index_meta (key, value) VALUES (?1, ?2)")
                .map_err(wrap_sqlite_error)?;
            meta_statement
                .execute(params![
                    EXCLUSION_FINGERPRINT_META_KEY,
                    exclusions.fingerprint()
                ])
                .map_err(wrap_sqlite_error)?;
        }
    }
    let image_tags_changed =
        sync_vault_file_tags_from_discovered_in_tx(&transaction, &discovered.images)?;
    if !nom_changed && !image_tags_changed {
        return Ok(false);
    }
    transaction.commit().map_err(wrap_sqlite_error)?;
    let _ = connection.execute_batch("PRAGMA analysis_limit = 400; PRAGMA optimize;");
    Ok(true)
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

/// Pipelines `rayon` chunk parsing with `SQLite` insertion over a bounded `sync_channel(1)` so
/// chunk `k+1` parses across CPU cores while `SQLite` inserts chunk `k`.
fn insert_discovered_nom_pipelined(
    statements: &mut InsertStatements<'_>,
    nom_files: &[DiscoveredNomFile],
    registry: &CompiledRegistry,
) -> Result<(), CoreError> {
    if nom_files.is_empty() {
        return Ok(());
    }
    let mut seen_ids = HashSet::with_capacity(nom_files.len());
    let mut seen_paths = HashSet::with_capacity(nom_files.len());
    if nom_files.len() <= INDEX_BATCH_SIZE {
        let batch = parse_chunk_in_parallel(nom_files, registry);
        return insert_rebuild_batch(statements, &mut seen_ids, &mut seen_paths, &batch);
    }

    let (sender, receiver) = sync_channel::<Vec<Option<PreparedEntityRows>>>(1);
    thread::scope(|scope| {
        scope.spawn(move || {
            for chunk in nom_files.chunks(INDEX_BATCH_SIZE) {
                let batch = parse_chunk_in_parallel(chunk, registry);
                if sender.send(batch).is_err() {
                    break;
                }
            }
        });

        let mut insert_result = Ok(());
        for batch in receiver {
            if let Err(error) =
                insert_rebuild_batch(statements, &mut seen_ids, &mut seen_paths, &batch)
            {
                insert_result = Err(error);
                break;
            }
        }
        insert_result
    })
}

/// Inserts one incremental parallel-parsed batch into the active transaction without retaining
/// earlier batches in memory, deduplicating both entity IDs and relative paths.
fn insert_incremental_batch(
    statements: &mut InsertStatements<'_>,
    unchanged_ids: &HashSet<String>,
    unchanged_paths: &HashSet<String>,
    inserted_ids: &mut HashSet<String>,
    inserted_paths: &mut HashSet<String>,
    batch: &[Option<PreparedEntityRows>],
) -> Result<(), CoreError> {
    for maybe_prepared in batch {
        let Some(prepared) = maybe_prepared else {
            continue;
        };
        if unchanged_ids.contains(&prepared.id)
            || unchanged_paths.contains(&prepared.relative_path)
            || inserted_ids.contains(&prepared.id)
            || inserted_paths.contains(&prepared.relative_path)
        {
            continue;
        }
        inserted_ids.insert(prepared.id.clone());
        inserted_paths.insert(prepared.relative_path.clone());
        statements.insert_prepared(prepared)?;
    }
    Ok(())
}

/// Pipelines incremental `rayon` chunk parsing with `SQLite` insertion over a bounded
/// `sync_channel(1)` whenever more than one batch requires re-parsing.
fn insert_incremental_nom_pipelined(
    statements: &mut InsertStatements<'_>,
    to_parse: &[&DiscoveredNomFile],
    unchanged_ids: &HashSet<String>,
    unchanged_paths: &HashSet<String>,
    registry: &CompiledRegistry,
) -> Result<(), CoreError> {
    if to_parse.is_empty() {
        return Ok(());
    }
    let mut inserted_ids: HashSet<String> = HashSet::with_capacity(to_parse.len());
    let mut inserted_paths: HashSet<String> = HashSet::with_capacity(to_parse.len());
    if to_parse.len() <= INDEX_BATCH_SIZE {
        let batch = parse_incremental_chunk_in_parallel(to_parse, registry);
        return insert_incremental_batch(
            statements,
            unchanged_ids,
            unchanged_paths,
            &mut inserted_ids,
            &mut inserted_paths,
            &batch,
        );
    }

    let (sender, receiver) = sync_channel::<Vec<Option<PreparedEntityRows>>>(1);
    thread::scope(|scope| {
        scope.spawn(move || {
            for chunk in to_parse.chunks(INDEX_BATCH_SIZE) {
                let batch = parse_incremental_chunk_in_parallel(chunk, registry);
                if sender.send(batch).is_err() {
                    break;
                }
            }
        });

        let mut insert_result = Ok(());
        for batch in receiver {
            if let Err(error) = insert_incremental_batch(
                statements,
                unchanged_ids,
                unchanged_paths,
                &mut inserted_ids,
                &mut inserted_paths,
                &batch,
            ) {
                insert_result = Err(error);
                break;
            }
        }
        insert_result
    })
}

/// Inserts one full-rebuild parallel-parsed batch into the active transaction, deduplicating both
/// entity IDs and relative paths.
fn insert_rebuild_batch(
    statements: &mut InsertStatements<'_>,
    seen_ids: &mut HashSet<String>,
    seen_paths: &mut HashSet<String>,
    batch: &[Option<PreparedEntityRows>],
) -> Result<(), CoreError> {
    for maybe_record in batch {
        let Some(record) = maybe_record else {
            continue;
        };
        if seen_ids.contains(&record.id) || seen_paths.contains(&record.relative_path) {
            continue;
        }
        seen_ids.insert(record.id.clone());
        seen_paths.insert(record.relative_path.clone());
        statements.insert_prepared(record)?;
    }
    Ok(())
}

/// Loads `(relative_path -> (id, stat))` for all currently indexed entities.
fn load_indexed_path_states(
    connection: &Connection,
) -> Result<HashMap<String, IndexedPathState>, CoreError> {
    let mut statement = connection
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
) -> Vec<Option<PreparedEntityRows>> {
    run_bounded_parallel(|| {
        chunk
            .par_iter()
            .map(|entry| parse_and_prepare_nom_file_for_index(entry, registry))
            .collect()
    })
}

/// Partitions discovered `.nom` files against indexed rows into unchanged IDs, files to re-parse,
/// and all stale entity IDs (both removed paths and previous IDs of modified paths).
fn partition_incremental_changes<'a>(
    discovered: &'a [DiscoveredNomFile],
    indexed_by_path: &HashMap<String, IndexedPathState>,
) -> IncrementalPartition<'a> {
    let mut discovered_paths: HashSet<&str> = HashSet::with_capacity(discovered.len());
    let mut unchanged_ids: HashSet<String> = HashSet::with_capacity(discovered.len());
    let mut unchanged_paths: HashSet<String> = HashSet::with_capacity(discovered.len());
    let mut to_parse: Vec<&'a DiscoveredNomFile> = Vec::new();
    let mut stale_ids: Vec<String> = Vec::new();

    for entry in discovered {
        let relative = entry.relative_path.as_str();
        if !discovered_paths.insert(relative) {
            continue;
        }
        if let Some(indexed) = indexed_by_path.get(relative) {
            let is_unchanged = indexed.stat.size_bytes > 0
                && indexed.stat.mtime_ns > 0
                && indexed.stat.size_bytes == entry.stat.size_bytes
                && indexed.stat.mtime_ns == entry.stat.mtime_ns;
            if is_unchanged {
                unchanged_ids.insert(indexed.id.clone());
                unchanged_paths.insert(relative.to_owned());
                continue;
            }
            stale_ids.push(indexed.id.clone());
        }
        to_parse.push(entry);
    }

    for (indexed_path, state) in indexed_by_path {
        if !discovered_paths.contains(indexed_path.as_str()) {
            stale_ids.push(state.id.clone());
        }
    }

    IncrementalPartition {
        stale_ids,
        to_parse,
        unchanged_ids,
        unchanged_paths,
    }
}

/// Reads one value from `index_meta` by key.
fn read_meta(connection: &Connection, key: &str) -> Result<Option<String>, CoreError> {
    let mut statement = connection
        .prepare("SELECT value FROM index_meta WHERE key = ?1")
        .map_err(wrap_sqlite_error)?;
    statement
        .query_row(params![key], |row| row.get(0))
        .optional()
        .map_err(wrap_sqlite_error)
}

/// Persists ruleset and exclusion fingerprints inside an active rebuild transaction.
fn write_rebuild_meta_in_tx(
    transaction: &Transaction<'_>,
    ruleset_fingerprint: &str,
    exclusions: &PathExclusionSet,
) -> Result<(), CoreError> {
    let mut meta_statement = transaction
        .prepare("INSERT OR REPLACE INTO index_meta (key, value) VALUES (?1, ?2)")
        .map_err(wrap_sqlite_error)?;
    meta_statement
        .execute(params![RULESET_FINGERPRINT_META_KEY, ruleset_fingerprint])
        .map_err(wrap_sqlite_error)?;
    meta_statement
        .execute(params![
            EXCLUSION_FINGERPRINT_META_KEY,
            exclusions.fingerprint()
        ])
        .map_err(wrap_sqlite_error)?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use std::fs::{self, File};
    use std::path::PathBuf;
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::time::{SystemTime, UNIX_EPOCH};

    use super::super::schema::{EntityFilter, INDEX_FILE_NAME};
    use super::super::store::VaultIndex;
    use super::*;
    use crate::runtime::RelativeNomPath;

    static SYNC_TEST_SEQUENCE: AtomicU64 = AtomicU64::new(0);

    fn unique_vault_directory(tag: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_or(0, |duration| duration.as_nanos());
        let sequence = SYNC_TEST_SEQUENCE.fetch_add(1, Ordering::Relaxed);
        let directory = std::env::temp_dir().join(format!(
            "stratomicon-index-sync-{tag}-{}-{nanos}-{sequence}",
            std::process::id()
        ));
        fs::create_dir_all(&directory).expect("create temp vault dir");
        directory
    }

    #[test]
    fn partition_incremental_changes_reindexes_files_when_mtime_is_zero_sentinel() {
        let discovered = vec![
            DiscoveredNomFile {
                absolute_path: PathBuf::from("/vault/ZeroMtime.nom"),
                relative_path: RelativeNomPath::parse("ZeroMtime.nom").expect("parse path"),
                stat: FileStatSignature {
                    mtime_ns: 0,
                    size_bytes: 128,
                },
            },
            DiscoveredNomFile {
                absolute_path: PathBuf::from("/vault/PositiveMtime.nom"),
                relative_path: RelativeNomPath::parse("PositiveMtime.nom").expect("parse path"),
                stat: FileStatSignature {
                    mtime_ns: 1_700_000_000_000_000_000,
                    size_bytes: 128,
                },
            },
        ];

        let mut indexed_by_path = HashMap::new();
        indexed_by_path.insert(
            "ZeroMtime.nom".to_owned(),
            IndexedPathState {
                id: "4zErOmT001".to_owned(),
                stat: FileStatSignature {
                    mtime_ns: 0,
                    size_bytes: 128,
                },
            },
        );
        indexed_by_path.insert(
            "PositiveMtime.nom".to_owned(),
            IndexedPathState {
                id: "5pOsMtM002".to_owned(),
                stat: FileStatSignature {
                    mtime_ns: 1_700_000_000_000_000_000,
                    size_bytes: 128,
                },
            },
        );

        let partition = partition_incremental_changes(&discovered, &indexed_by_path);
        assert_eq!(
            partition.to_parse.len(),
            1,
            "files with mtime_ns == 0 sentinel must be re-parsed"
        );
        assert_eq!(
            partition.to_parse[0].relative_path.as_str(),
            "ZeroMtime.nom"
        );
        assert_eq!(partition.stale_ids, vec!["4zErOmT001".to_owned()]);
        assert!(partition.unchanged_ids.contains("5pOsMtM002"));
        assert!(!partition.unchanged_ids.contains("4zErOmT001"));
    }

    #[test]
    fn incremental_sync_reindexes_same_size_edit_when_mtime_maps_to_zero_sentinel() {
        let vault_root = unique_vault_directory("mtime-zero-sentinel");
        let nom_path = vault_root.join("Alpha.nom");
        let version_one = concat!(
            "NOM 1.0.0\n\n",
            "record 4aLpHa0001 2026-12-23T09:00:00Z {\n",
            "    note n1 2026-12-23T09:00:00Z {\n",
            "        body \"TokenOld1\"\n",
            "    }\n",
            "}\n",
        );
        let version_two = concat!(
            "NOM 1.0.0\n\n",
            "record 4aLpHa0001 2026-12-23T09:00:00Z {\n",
            "    note n1 2026-12-23T09:00:00Z {\n",
            "        body \"TokenNew2\"\n",
            "    }\n",
            "}\n",
        );
        assert_eq!(version_one.len(), version_two.len());

        // UNIX_EPOCH produces FileStatSignature::mtime_ns == 0 across all platforms.
        fs::write(&nom_path, version_one).expect("write version one");
        File::options()
            .write(true)
            .open(&nom_path)
            .expect("open version one")
            .set_modified(UNIX_EPOCH)
            .expect("set UNIX_EPOCH mtime");

        let registry = CompiledRegistry::empty();
        let database_path = vault_root.join(".stratomicon").join(INDEX_FILE_NAME);
        let mut index = VaultIndex::open(&database_path).expect("open index");
        index
            .sync_from_vault_directory(&vault_root, &registry)
            .expect("initial sync");

        // Overwrite with identical byte length and UNIX_EPOCH (mtime_ns == 0).
        fs::write(&nom_path, version_two).expect("write version two");
        File::options()
            .write(true)
            .open(&nom_path)
            .expect("open version two")
            .set_modified(UNIX_EPOCH)
            .expect("set UNIX_EPOCH mtime again");
        index
            .sync_from_vault_directory(&vault_root, &registry)
            .expect("second sync");

        let matches_new = index
            .list_entities(&EntityFilter {
                search_query: Some("TokenNew2".to_owned()),
                ..EntityFilter::default()
            })
            .expect("search TokenNew2");
        assert_eq!(
            matches_new.len(),
            1,
            "incremental sync must re-index modified files whose mtime_ns == 0 sentinel"
        );

        #[cfg(unix)]
        {
            use std::time::Duration;

            let version_three = concat!(
                "NOM 1.0.0\n\n",
                "record 4aLpHa0001 2026-12-23T09:00:00Z {\n",
                "    note n1 2026-12-23T09:00:00Z {\n",
                "        body \"TokenPre3\"\n",
                "    }\n",
                "}\n",
            );
            assert_eq!(version_two.len(), version_three.len());
            fs::write(&nom_path, version_three).expect("write version three");
            File::options()
                .write(true)
                .open(&nom_path)
                .expect("open version three")
                .set_modified(UNIX_EPOCH - Duration::from_hours(24))
                .expect("set pre-epoch mtime");
            index
                .sync_from_vault_directory(&vault_root, &registry)
                .expect("third sync");

            let matches_pre_epoch = index
                .list_entities(&EntityFilter {
                    search_query: Some("TokenPre3".to_owned()),
                    ..EntityFilter::default()
                })
                .expect("search TokenPre3");
            assert_eq!(
                matches_pre_epoch.len(),
                1,
                "incremental sync must re-index modified files with pre-1970 mtime mapping to 0"
            );
        }

        drop(index);
        let _ = fs::remove_dir_all(&vault_root);
    }

    #[test]
    fn foreign_keys_off_guard_restores_pragma_on_early_drop_and_explicit_restore() {
        let mut connection = Connection::open_in_memory().expect("open in-memory sqlite");
        connection
            .execute_batch("PRAGMA foreign_keys = ON;")
            .expect("enable foreign_keys");

        // Early drop (simulating `?` error exit) must unconditionally restore foreign_keys = ON.
        {
            let mut guard = ForeignKeysOffGuard::new(&mut connection).expect("disable fk");
            let during: i64 = guard
                .connection_mut()
                .query_row("PRAGMA foreign_keys", [], |row| row.get(0))
                .expect("query fk during guard");
            assert_eq!(during, 0, "foreign_keys must be OFF while guard is held");
        }
        let after_drop: i64 = connection
            .query_row("PRAGMA foreign_keys", [], |row| row.get(0))
            .expect("query fk after drop");
        assert_eq!(
            after_drop, 1,
            "ForeignKeysOffGuard Drop must restore PRAGMA foreign_keys = ON"
        );

        // Explicit restore() must also restore foreign_keys = ON.
        let guard = ForeignKeysOffGuard::new(&mut connection).expect("disable fk again");
        guard.restore().expect("explicit restore");
        let after_restore: i64 = connection
            .query_row("PRAGMA foreign_keys", [], |row| row.get(0))
            .expect("query fk after restore");
        assert_eq!(after_restore, 1);
    }

    #[test]
    fn rebuild_connection_and_staging_restore_foreign_keys_and_match_all_secondary_indexes() {
        let vault_root = unique_vault_directory("rebuild-fk-and-indexes");
        let folder_count = 4usize;
        let doc_count = INDEX_BATCH_SIZE + 48;
        for folder_index in 0..folder_count {
            fs::create_dir_all(vault_root.join(format!("sub_{folder_index:02}")))
                .expect("create subfolder");
        }
        for index in 0..doc_count {
            let folder_index = index % folder_count;
            let next_index = (index + 1) % doc_count;
            let content = format!(
                concat!(
                    "NOM 1.0.0\n\n",
                    "record 4rEbLd{index:04} 2026-12-30T09:00:00Z {{\n",
                    "    tags \"rebuild\" \"bucket-{folder_index:02}\"\n",
                    "    note n1 2026-12-30T09:00:00Z {{\n",
                    "        body \"Pipelined rebuild needle-{index:04} linking [[4rEbLd{next_index:04}]]\"\n",
                    "    }}\n",
                    "}}\n"
                ),
                index = index,
                folder_index = folder_index,
                next_index = next_index,
            );
            fs::write(
                vault_root
                    .join(format!("sub_{folder_index:02}"))
                    .join(format!("Doc {index:04}.nom")),
                content,
            )
            .expect("write nom file");
        }

        let registry = CompiledRegistry::empty();
        let exclusions = PathExclusionSet::empty();

        // Baseline fresh index for exact secondary index inventory comparison.
        let baseline_db = vault_root.join(".stratomicon").join("baseline.sqlite3");
        let baseline_index = VaultIndex::open(&baseline_db).expect("open baseline index");
        let expected_indexes = list_secondary_index_names(baseline_index.connection_for_test());
        assert_eq!(
            expected_indexes.len(),
            31,
            "baseline schema must define all 31 secondary indexes"
        );
        drop(baseline_index);

        // 1. Live connection rebuild (drop indexes -> bulk pipelined insert -> rebuild indexes -> FK ON).
        let live_db = vault_root.join(".stratomicon").join(INDEX_FILE_NAME);
        let mut live_index = VaultIndex::open(&live_db).expect("open live index");
        let live_stats = live_index
            .rebuild_from_vault_directory_with_exclusions(&vault_root, &registry, &exclusions)
            .expect("rebuild live index");
        assert_eq!(live_stats.entity_count, doc_count);
        assert_eq!(live_stats.block_count, doc_count);
        assert_eq!(live_stats.link_count, doc_count);

        let live_fk: i64 = live_index
            .connection_for_test()
            .query_row("PRAGMA foreign_keys", [], |row| row.get(0))
            .expect("query live foreign_keys");
        assert_eq!(
            live_fk, 1,
            "rebuild_connection_from_vault_directory must restore PRAGMA foreign_keys = ON"
        );
        let live_indexes = list_secondary_index_names(live_index.connection_for_test());
        assert_eq!(
            live_indexes, expected_indexes,
            "rebuilt live index must preserve exact parity for all 31 secondary indexes"
        );
        let trigger_count: i64 = live_index
            .connection_for_test()
            .query_row(
                "SELECT COUNT(*) FROM sqlite_master WHERE type = 'trigger' AND name = 'trg_entities_after_delete'",
                [],
                |row| row.get(0),
            )
            .expect("query delete trigger");
        assert_eq!(
            trigger_count, 1,
            "trg_entities_after_delete must be restored after rebuild"
        );

        // Verify FTS5 search and ON DELETE CASCADE still work after rebuild.
        let search_target = format!("needle-{:04}", doc_count - 1);
        let hits = live_index
            .list_entities(&EntityFilter {
                search_query: Some(search_target.clone()),
                ..EntityFilter::default()
            })
            .expect("FTS search after rebuild");
        assert_eq!(hits.len(), 1);
        live_index
            .delete_entity(&hits[0].id)
            .expect("delete entity with active foreign_keys cascade");
        let after_delete_hits = live_index
            .list_entities(&EntityFilter {
                search_query: Some(search_target),
                ..EntityFilter::default()
            })
            .expect("FTS search after delete");
        assert!(
            after_delete_hits.is_empty(),
            "deleting rebuilt entity must remove its FTS5 row via trigger"
        );
        let orphaned_blocks: i64 = live_index
            .connection_for_test()
            .query_row(
                "SELECT COUNT(*) FROM blocks WHERE entity_id = ?1",
                params![hits[0].id],
                |row| row.get(0),
            )
            .expect("check cascaded blocks");
        assert_eq!(
            orphaned_blocks, 0,
            "deleting rebuilt entity must cascade delete blocks via foreign_keys = ON"
        );
        drop(live_index);

        // 2. Staging bulk rebuild (tables only -> pipelined insert -> bulk indexes -> FK ON).
        let staging_db = vault_root.join(".stratomicon").join("staging.sqlite3");
        let mut staging_index = VaultIndex::open_staging_bulk(&staging_db).expect("open staging");
        let staging_stats = staging_index
            .rebuild_staging_bulk_from_vault_directory(&vault_root, &registry, &exclusions)
            .expect("rebuild staging index");
        assert_eq!(staging_stats.entity_count, doc_count);
        assert_eq!(staging_stats.block_count, doc_count);
        let staging_fk: i64 = staging_index
            .connection_for_test()
            .query_row("PRAGMA foreign_keys", [], |row| row.get(0))
            .expect("query staging foreign_keys");
        assert_eq!(
            staging_fk, 1,
            "rebuild_staging_bulk_from_vault_directory must restore PRAGMA foreign_keys = ON"
        );
        assert_eq!(
            list_secondary_index_names(staging_index.connection_for_test()),
            expected_indexes,
            "staging bulk rebuild must create all 31 secondary indexes"
        );
        drop(staging_index);

        let _ = fs::remove_dir_all(&vault_root);
    }

    fn list_secondary_index_names(connection: &Connection) -> Vec<String> {
        let mut stmt = connection
            .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name LIKE 'idx_%' ORDER BY name ASC")
            .expect("prepare index list");
        stmt.query_map([], |row| row.get::<_, String>(0))
            .expect("query index list")
            .collect::<Result<Vec<_>, _>>()
            .expect("collect index list")
    }
}
