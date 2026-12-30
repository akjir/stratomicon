// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Chunked `rayon` parallel rebuilds, two-pass incremental synchronization, and change partitioning
//! for the disposable `SQLite` vault index.

use std::collections::{HashMap, HashSet};
use std::path::Path;

use rayon::prelude::{IntoParallelRefIterator, ParallelIterator};
use rusqlite::{params, Connection, OptionalExtension, Transaction};
use stratomicon_library::PathExclusionSet;
use stratomicon_ruleset::CompiledRegistry;

use crate::error::CoreError;
use crate::fs_util::FileStatSignature;

use super::extract::parse_and_prepare_nom_file_for_index;
use super::file_tags_index::{rebuild_vault_file_tags_in_tx, sync_vault_file_tags_in_tx};
use super::fingerprint::compute_ruleset_fingerprint;
use super::query::collect_rows;
use super::schema::{
    discover_nom_files, wrap_sqlite_error, DiscoveredNomFile, InsertStatements, PreparedEntityRows,
    EXCLUSION_FINGERPRINT_META_KEY, INDEX_BATCH_SIZE, INDEX_SECONDARY_INDEXES_SQL,
    RULESET_FINGERPRINT_META_KEY,
};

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
/// indexes) in one transaction, then creates all 30 secondary B-tree indexes and runs `ANALYZE`.
pub(super) fn rebuild_staging_bulk_from_vault_directory(
    connection: &mut Connection,
    vault_root: &Path,
    registry: &CompiledRegistry,
    exclusions: &PathExclusionSet,
) -> Result<(), CoreError> {
    let discovered = discover_nom_files(vault_root, exclusions)?;
    let fingerprint = compute_ruleset_fingerprint(registry);

    let transaction = connection.transaction().map_err(wrap_sqlite_error)?;
    {
        let mut statements = InsertStatements::prepare(&transaction)?;
        let mut seen_ids = HashSet::with_capacity(discovered.len());
        let mut seen_paths = HashSet::with_capacity(discovered.len());
        for chunk in discovered.chunks(INDEX_BATCH_SIZE) {
            let batch = parse_chunk_in_parallel(chunk, registry);
            insert_rebuild_batch(&mut statements, &mut seen_ids, &mut seen_paths, &batch)?;
        }
    }
    rebuild_vault_file_tags_in_tx(&transaction, vault_root, exclusions)?;
    {
        let mut meta_statement = transaction
            .prepare("INSERT OR REPLACE INTO index_meta (key, value) VALUES (?1, ?2)")
            .map_err(wrap_sqlite_error)?;
        meta_statement
            .execute(params![RULESET_FINGERPRINT_META_KEY, fingerprint])
            .map_err(wrap_sqlite_error)?;
        meta_statement
            .execute(params![
                EXCLUSION_FINGERPRINT_META_KEY,
                exclusions.fingerprint()
            ])
            .map_err(wrap_sqlite_error)?;
    }
    transaction.commit().map_err(wrap_sqlite_error)?;

    // Build all 30 secondary B-tree indexes in optimal bulk-sorted passes after rows are loaded.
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
    exclusions: &PathExclusionSet,
) -> Result<(), CoreError> {
    let discovered = discover_nom_files(vault_root, exclusions)?;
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
        let mut seen_paths = HashSet::with_capacity(discovered.len());
        for chunk in discovered.chunks(INDEX_BATCH_SIZE) {
            let batch = parse_chunk_in_parallel(chunk, registry);
            insert_rebuild_batch(&mut statements, &mut seen_ids, &mut seen_paths, &batch)?;
        }
    }
    rebuild_vault_file_tags_in_tx(&transaction, vault_root, exclusions)?;
    {
        let mut meta_statement = transaction
            .prepare("INSERT OR REPLACE INTO index_meta (key, value) VALUES (?1, ?2)")
            .map_err(wrap_sqlite_error)?;
        meta_statement
            .execute(params![RULESET_FINGERPRINT_META_KEY, fingerprint])
            .map_err(wrap_sqlite_error)?;
        meta_statement
            .execute(params![
                EXCLUSION_FINGERPRINT_META_KEY,
                exclusions.fingerprint()
            ])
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

    let discovered = discover_nom_files(vault_root, exclusions)?;
    let indexed_by_path = load_indexed_path_states(connection)?;
    let partition = partition_incremental_changes(&discovered, &indexed_by_path);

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
            let mut inserted_ids: HashSet<String> =
                HashSet::with_capacity(partition.to_parse.len());
            let mut inserted_paths: HashSet<String> =
                HashSet::with_capacity(partition.to_parse.len());
            for chunk in partition.to_parse.chunks(INDEX_BATCH_SIZE) {
                let batch = parse_incremental_chunk_in_parallel(chunk, registry);
                insert_incremental_batch(
                    &mut statements,
                    &partition.unchanged_ids,
                    &partition.unchanged_paths,
                    &mut inserted_ids,
                    &mut inserted_paths,
                    &batch,
                )?;
            }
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
    let image_tags_changed = sync_vault_file_tags_in_tx(&transaction, vault_root, exclusions)?;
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
}
