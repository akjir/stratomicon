// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Chunked `rayon` parallel rebuilds, two-pass incremental synchronization, and change partitioning
//! for the disposable `SQLite` vault index.

use std::collections::{HashMap, HashSet};
use std::path::Path;

use rayon::prelude::{IntoParallelRefIterator, ParallelIterator};
use rusqlite::{params, Connection, OptionalExtension, Transaction};
use stratomicon_ruleset::CompiledRegistry;

use crate::error::CoreError;
use crate::fs_util::FileStatSignature;

use super::extract::parse_and_prepare_nom_file_for_index;
use super::fingerprint::compute_ruleset_fingerprint;
use super::query::collect_rows;
use super::schema::{
    discover_nom_files, wrap_sqlite_error, DiscoveredNomFile, InsertStatements, PreparedEntityRows,
    INDEX_BATCH_SIZE, INDEX_SECONDARY_INDEXES_SQL, RULESET_FINGERPRINT_META_KEY,
};

/// Existing `SQLite` stat state loaded for one relative `.nom` path during incremental sync.
struct IndexedPathState {
    id: String,
    stat: FileStatSignature,
}

/// Partitioned incremental diff separating unchanged entity IDs, paths to re-parse, and stale IDs
/// to delete prior to insertion.
struct IncrementalPartition<'a> {
    stale_ids: Vec<String>,
    to_parse: Vec<&'a DiscoveredNomFile>,
    unchanged_ids: HashSet<String>,
}

/// Bulk-populates a fresh staging `SQLite` database (opened with tables only, zero secondary
/// indexes) in one transaction, then creates all 29 secondary B-tree indexes and runs `ANALYZE`.
pub(super) fn rebuild_staging_bulk_from_vault_directory(
    connection: &mut Connection,
    vault_root: &Path,
    registry: &CompiledRegistry,
) -> Result<(), CoreError> {
    let discovered = discover_nom_files(vault_root)?;
    let fingerprint = compute_ruleset_fingerprint(registry);

    let transaction = connection.transaction().map_err(wrap_sqlite_error)?;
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

    // Build all 29 secondary B-tree indexes in optimal bulk-sorted passes after rows are loaded.
    connection
        .execute_batch(INDEX_SECONDARY_INDEXES_SQL)
        .map_err(wrap_sqlite_error)?;
    connection
        .execute_batch("PRAGMA analysis_limit = 400; ANALYZE;")
        .map_err(wrap_sqlite_error)?;
    Ok(())
}

/// Rebuilds the disposable `SQLite` cache completely from all `.nom` files under `vault_root`
/// using chunked `rayon` parallel parsing so peak heap usage stays bounded at `O(INDEX_BATCH_SIZE)`.
pub(super) fn rebuild_connection_from_vault_directory(
    connection: &mut Connection,
    vault_root: &Path,
    registry: &CompiledRegistry,
) -> Result<(), CoreError> {
    let discovered = discover_nom_files(vault_root)?;
    let fingerprint = compute_ruleset_fingerprint(registry);

    let transaction = connection.transaction().map_err(wrap_sqlite_error)?;
    transaction
        .execute_batch(
            "DELETE FROM entity_diagnostics;
             DELETE FROM links;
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
    // Bounded query-planner statistics allow SQLite to pick selective covering indexes over table scans.
    connection
        .execute_batch("PRAGMA analysis_limit = 400; ANALYZE;")
        .map_err(wrap_sqlite_error)?;
    Ok(())
}

/// Incrementally synchronizes `connection` against `vault_root`, deleting all stale/replaced
/// entity rows in Pass 1 before inserting freshly parsed batches in Pass 2 so file moves or swaps
/// (`b.nom -> a.nom` or `a.nom <-> b.nom`) never delete a newly inserted row.
pub(super) fn sync_connection_from_vault_directory(
    connection: &mut Connection,
    vault_root: &Path,
    registry: &CompiledRegistry,
) -> Result<(), CoreError> {
    let fingerprint = compute_ruleset_fingerprint(registry);
    let stored_fingerprint = read_meta(connection, RULESET_FINGERPRINT_META_KEY)?;
    if stored_fingerprint.as_deref() != Some(fingerprint.as_str()) {
        return rebuild_connection_from_vault_directory(connection, vault_root, registry);
    }

    let discovered = discover_nom_files(vault_root)?;
    let indexed_by_path = load_indexed_path_states(connection)?;
    let partition = partition_incremental_changes(&discovered, &indexed_by_path);

    if partition.to_parse.is_empty() && partition.stale_ids.is_empty() {
        return Ok(());
    }

    let transaction = connection.transaction().map_err(wrap_sqlite_error)?;
    // Pass 1: remove every deleted or modified path's previous row before inserting any replacement.
    delete_entity_ids_in_tx(&transaction, &partition.stale_ids)?;
    // Pass 2: parse changed/added files in bounded parallel chunks and insert non-colliding entities.
    {
        let mut statements = InsertStatements::prepare(&transaction)?;
        let mut inserted_ids: HashSet<String> = HashSet::with_capacity(partition.to_parse.len());
        for chunk in partition.to_parse.chunks(INDEX_BATCH_SIZE) {
            let batch = parse_incremental_chunk_in_parallel(chunk, registry);
            insert_incremental_batch(
                &mut statements,
                &partition.unchanged_ids,
                &mut inserted_ids,
                &batch,
            )?;
        }
    }
    transaction.commit().map_err(wrap_sqlite_error)?;
    let _ = connection.execute_batch("PRAGMA analysis_limit = 400; PRAGMA optimize;");
    Ok(())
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

/// Inserts one incremental parallel-parsed batch into the active transaction without retaining
/// earlier batches in memory.
fn insert_incremental_batch(
    statements: &mut InsertStatements<'_>,
    unchanged_ids: &HashSet<String>,
    inserted_ids: &mut HashSet<String>,
    batch: &[Option<PreparedEntityRows>],
) -> Result<(), CoreError> {
    for maybe_prepared in batch {
        let Some(prepared) = maybe_prepared else {
            continue;
        };
        if unchanged_ids.contains(&prepared.id) || !inserted_ids.insert(prepared.id.clone()) {
            continue;
        }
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
    let mut to_parse: Vec<&'a DiscoveredNomFile> = Vec::new();
    let mut stale_ids: Vec<String> = Vec::new();

    for entry in discovered {
        let relative = entry.relative_path.as_str();
        discovered_paths.insert(relative);
        if let Some(indexed) = indexed_by_path.get(relative) {
            let is_unchanged = indexed.stat.size_bytes > 0
                && indexed.stat.size_bytes == entry.stat.size_bytes
                && indexed.stat.mtime_ns == entry.stat.mtime_ns;
            if is_unchanged {
                unchanged_ids.insert(indexed.id.clone());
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
