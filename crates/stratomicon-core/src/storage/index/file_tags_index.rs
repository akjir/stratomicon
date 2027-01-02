// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Disposable `SQLite` v9 image metadata and hierarchical tag indexing, incremental stat-based
//! fast-path synchronization, and WAL-safe listing/prefix queries.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::Path;

use rayon::prelude::{IntoParallelRefIterator, ParallelIterator};
use rusqlite::types::Value as SqlValue;
use rusqlite::{params, params_from_iter, Connection, OptionalExtension, Statement, Transaction};
use stratomicon_library::{
    normalize_tag, normalize_tag_key, rewrite_relative_path_prefix, tag_ancestor_paths,
    PathExclusionSet,
};

use crate::error::CoreError;
use crate::fs_util::FileStatSignature;
use crate::index_health::IndexHealthStatus;
use crate::runtime::{RelativeFolderPath, RelativeVaultPath};
use crate::storage::file_tags::{
    extract_vault_image_tags_from_paths, FileTagSource, PreparedVaultFileTags, VaultFileTagDetail,
    VaultFileTagFilter, VaultFileTagSummary, VaultFileTagsListing, VaultTagCount,
};

use super::query::folder_prefix_bounds;
use super::schema::{
    discover_vault_entries_under, run_bounded_parallel, wrap_sqlite_error, DiscoveredImageEntry,
    ReadSnapshotGuard, INDEX_BATCH_SIZE,
};

/// Maximum matched image paths bound per chunked `IN (?, ...)` `vault_file_tags` lookup.
const TAG_SQL_CHUNK_SIZE: usize = 200;

/// Stored `SQLite` stat fingerprint for one indexed image row used by incremental sync.
#[derive(Clone, Debug, Eq, PartialEq)]
struct IndexedImageStatRow {
    file_stat: FileStatSignature,
    sidecar_path: Option<String>,
    sidecar_stat: Option<FileStatSignature>,
}

/// Complete `vault_file_metadata` row fetched in one batched range scan during folder relocation.
struct MovedMetaRow {
    file_mtime_ns: i64,
    file_size_bytes: i64,
    relative_path: String,
    sidecar_mtime_ns: Option<i64>,
    sidecar_path: Option<String>,
    sidecar_size_bytes: Option<i64>,
    tag_source: String,
}

/// Discovers all non-hidden, non-excluded taggable media files and their companion `.xmp` sidecars
/// beneath `start_directory` using the shared bounded vault discovery helper.
pub(super) fn discover_vault_images_and_sidecars_under(
    vault_root: &Path,
    start_directory: &Path,
    exclusions: &PathExclusionSet,
) -> Result<Vec<DiscoveredImageEntry>, CoreError> {
    let entries = discover_vault_entries_under(vault_root, start_directory, exclusions, true)?;
    Ok(entries.images)
}

/// Bulk-rebuilds `vault_file_metadata` and `vault_file_tags` inside an active `SQLite` transaction
/// from pre-discovered media entries using bounded `rayon` parallel extraction chunks.
pub(super) fn rebuild_vault_file_tags_from_discovered_in_tx(
    transaction: &Transaction<'_>,
    discovered: &[DiscoveredImageEntry],
) -> Result<(), CoreError> {
    transaction
        .execute_batch(
            "DELETE FROM vault_file_tags;
             DELETE FROM vault_file_metadata;",
        )
        .map_err(wrap_sqlite_error)?;

    insert_extracted_chunks_in_tx(transaction, discovered)
}

/// Incrementally synchronizes `vault_file_metadata` and `vault_file_tags` inside `transaction`
/// from pre-discovered media entries, requiring `mtime_ns > 0 && size_bytes > 0` for both media
/// and sidecar stat fast-path matches so zero-sentinel timestamps never skip re-extraction.
///
/// Returns `Ok(true)` when any row changed in `SQLite`.
pub(super) fn sync_vault_file_tags_from_discovered_in_tx(
    transaction: &Transaction<'_>,
    discovered: &[DiscoveredImageEntry],
) -> Result<bool, CoreError> {
    let existing = load_indexed_image_stats(transaction)?;

    let mut live_paths: HashSet<&str> = HashSet::with_capacity(discovered.len());
    let mut to_extract: Vec<&DiscoveredImageEntry> = Vec::new();
    let mut to_delete: Vec<String> = Vec::new();

    for entry in discovered {
        live_paths.insert(entry.image_rel.as_str());
        let unchanged = existing
            .get(&entry.image_rel)
            .is_some_and(|indexed| image_row_matches_fast_path(indexed, entry));
        if !unchanged {
            if existing.contains_key(&entry.image_rel) {
                to_delete.push(entry.image_rel.clone());
            }
            to_extract.push(entry);
        }
    }

    for indexed_path in existing.keys() {
        if !live_paths.contains(indexed_path.as_str()) {
            to_delete.push(indexed_path.clone());
        }
    }

    if to_delete.is_empty() && to_extract.is_empty() {
        return Ok(false);
    }

    if !to_delete.is_empty() {
        let mut del_stmt = transaction
            .prepare("DELETE FROM vault_file_metadata WHERE relative_path = ?1")
            .map_err(wrap_sqlite_error)?;
        for path in &to_delete {
            del_stmt.execute(params![path]).map_err(wrap_sqlite_error)?;
        }
    }

    insert_extracted_ref_chunks_in_tx(transaction, &to_extract)?;
    Ok(true)
}

/// Upserts one image's metadata and tags inside `connection`.
pub(super) fn upsert_vault_file_tags_on_connection(
    connection: &mut Connection,
    prepared: &PreparedVaultFileTags,
) -> Result<(), CoreError> {
    let transaction = connection.transaction().map_err(wrap_sqlite_error)?;
    {
        let mut delete_stmt = transaction
            .prepare("DELETE FROM vault_file_metadata WHERE relative_path = ?1")
            .map_err(wrap_sqlite_error)?;
        delete_stmt
            .execute(params![prepared.relative_path])
            .map_err(wrap_sqlite_error)?;
    }
    {
        let mut meta_stmt = prepare_meta_insert(&transaction)?;
        let mut tag_stmt = prepare_tag_insert(&transaction)?;
        insert_single_prepared(&mut meta_stmt, &mut tag_stmt, prepared)?;
    }
    transaction.commit().map_err(wrap_sqlite_error)?;
    Ok(())
}

/// Deletes one image's metadata and cascading tag rows from `connection`.
pub(super) fn delete_vault_file_tags_on_connection(
    connection: &mut Connection,
    relative_path: &str,
) -> Result<(), CoreError> {
    let mut statement = connection
        .prepare("DELETE FROM vault_file_metadata WHERE relative_path = ?1")
        .map_err(wrap_sqlite_error)?;
    statement
        .execute(params![relative_path])
        .map_err(wrap_sqlite_error)?;
    Ok(())
}

/// Deletes all image metadata and cascading tag rows strictly beneath `folder_prefix`.
pub(super) fn delete_vault_file_tags_under_folder_on_connection(
    connection: &mut Connection,
    folder_prefix: &str,
) -> Result<(), CoreError> {
    let (prefix, upper) = folder_prefix_bounds(folder_prefix);
    let mut statement = connection
        .prepare("DELETE FROM vault_file_metadata WHERE relative_path >= ?1 AND relative_path < ?2")
        .map_err(wrap_sqlite_error)?;
    statement
        .execute(params![prefix, upper])
        .map_err(wrap_sqlite_error)?;
    Ok(())
}

/// Rewrites `relative_path`, `relative_path_lower`, and `sidecar_path` for all indexed images under
/// `old_folder` when renaming or moving a vault folder using two batched range scans and one
/// range delete instead of `2N` per-file queries.
pub(super) fn rename_vault_file_tags_folder_on_connection(
    connection: &mut Connection,
    old_folder: &str,
    new_folder: &str,
) -> Result<(), CoreError> {
    let (prefix, upper) = folder_prefix_bounds(old_folder);
    let transaction = connection.transaction().map_err(wrap_sqlite_error)?;
    let meta_rows: Vec<MovedMetaRow> = {
        let mut stmt = transaction
            .prepare(
                "SELECT relative_path, file_mtime_ns, file_size_bytes, sidecar_path,
                        sidecar_mtime_ns, sidecar_size_bytes, tag_source
                 FROM vault_file_metadata
                 WHERE relative_path >= ?1 AND relative_path < ?2
                 ORDER BY relative_path ASC",
            )
            .map_err(wrap_sqlite_error)?;
        let iter = stmt
            .query_map(params![&prefix, &upper], |row| {
                Ok(MovedMetaRow {
                    file_mtime_ns: row.get(1)?,
                    file_size_bytes: row.get(2)?,
                    relative_path: row.get(0)?,
                    sidecar_mtime_ns: row.get(4)?,
                    sidecar_path: row.get(3)?,
                    sidecar_size_bytes: row.get(5)?,
                    tag_source: row.get(6)?,
                })
            })
            .map_err(wrap_sqlite_error)?;
        iter.collect::<Result<Vec<_>, _>>()
            .map_err(wrap_sqlite_error)?
    };

    if !meta_rows.is_empty() {
        let mut tags_by_path: HashMap<String, Vec<String>> =
            HashMap::with_capacity(meta_rows.len());
        {
            let mut tag_stmt = transaction
                .prepare(
                    "SELECT relative_path, tag_display
                     FROM vault_file_tags
                     WHERE relative_path >= ?1 AND relative_path < ?2
                     ORDER BY relative_path ASC, tag_key ASC",
                )
                .map_err(wrap_sqlite_error)?;
            let rows = tag_stmt
                .query_map(params![&prefix, &upper], |row| {
                    Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
                })
                .map_err(wrap_sqlite_error)?;
            for row in rows {
                let (path, display) = row.map_err(wrap_sqlite_error)?;
                tags_by_path.entry(path).or_default().push(display);
            }
        }

        let mut rewritten: Vec<PreparedVaultFileTags> = Vec::with_capacity(meta_rows.len());
        for row in meta_rows {
            let Some(new_rel) =
                rewrite_relative_path_prefix(&row.relative_path, old_folder, new_folder)
            else {
                continue;
            };
            let new_sidecar = row
                .sidecar_path
                .as_deref()
                .and_then(|sidecar| rewrite_relative_path_prefix(sidecar, old_folder, new_folder));
            let sidecar_stat = match (row.sidecar_mtime_ns, row.sidecar_size_bytes) {
                (Some(mtime_ns), Some(size_bytes)) => Some(FileStatSignature {
                    mtime_ns,
                    size_bytes,
                }),
                _ => None,
            };
            let tags = tags_by_path.remove(&row.relative_path).unwrap_or_default();
            rewritten.push(PreparedVaultFileTags {
                file_stat: FileStatSignature {
                    mtime_ns: row.file_mtime_ns,
                    size_bytes: row.file_size_bytes,
                },
                relative_path_lower: new_rel.to_lowercase(),
                relative_path: new_rel,
                sidecar_path: new_sidecar,
                sidecar_stat,
                source: FileTagSource::from_str_name(&row.tag_source)
                    .unwrap_or(FileTagSource::None),
                tags,
            });
        }

        {
            let mut delete_stmt = transaction
                .prepare(
                    "DELETE FROM vault_file_metadata
                     WHERE relative_path >= ?1 AND relative_path < ?2",
                )
                .map_err(wrap_sqlite_error)?;
            delete_stmt
                .execute(params![&prefix, &upper])
                .map_err(wrap_sqlite_error)?;
        }

        {
            let mut meta_stmt = prepare_meta_insert(&transaction)?;
            let mut tag_stmt = prepare_tag_insert(&transaction)?;
            for prepared in &rewritten {
                insert_single_prepared(&mut meta_stmt, &mut tag_stmt, prepared)?;
            }
        }
    }

    transaction.commit().map_err(wrap_sqlite_error)?;
    Ok(())
}

/// Queries a single vault image's indexed tags from a read-only or writable `SQLite` connection
/// inside one atomic `SQLite` WAL read snapshot.
pub(super) fn query_vault_file_tags_by_path(
    connection: &Connection,
    relative_path: &str,
) -> Result<Option<VaultFileTagDetail>, CoreError> {
    let snapshot = ReadSnapshotGuard::begin(connection)?;
    let meta: Option<(Option<String>, String)> = {
        let mut meta_stmt = connection
            .prepare(
                "SELECT sidecar_path, tag_source FROM vault_file_metadata WHERE relative_path = ?1",
            )
            .map_err(wrap_sqlite_error)?;
        meta_stmt
            .query_row(params![relative_path], |row| Ok((row.get(0)?, row.get(1)?)))
            .optional()
            .map_err(wrap_sqlite_error)?
    };

    let Some((sidecar_path, source_str)) = meta else {
        snapshot.finish()?;
        return Ok(None);
    };
    let tags = {
        let mut stmt = connection
            .prepare(
                "SELECT tag_display FROM vault_file_tags WHERE relative_path = ?1 ORDER BY tag_key ASC",
            )
            .map_err(wrap_sqlite_error)?;
        let rows = stmt
            .query_map(params![relative_path], |row| row.get::<_, String>(0))
            .map_err(wrap_sqlite_error)?;
        rows.collect::<Result<Vec<_>, _>>()
            .map_err(wrap_sqlite_error)?
    };
    snapshot.finish()?;

    Ok(Some(VaultFileTagDetail {
        relative_path: relative_path.to_owned(),
        sidecar_path,
        source: FileTagSource::from_str_name(&source_str).unwrap_or(FileTagSource::None),
        tags,
    }))
}

/// Queries all indexed vault images matching `filter` along with rolled-up hierarchical tag counts
/// inside one atomic `SQLite` WAL read snapshot, pushing `folder_prefix`, `tag_prefix`, and
/// `include_untagged` predicates down into `SQLite` and aggregating ancestor counts with a
/// reusable per-file scratch `HashSet` (zero path cloning).
pub(super) fn query_vault_file_tags_listing(
    connection: &Connection,
    filter: &VaultFileTagFilter,
    index_status: IndexHealthStatus,
) -> Result<VaultFileTagsListing, CoreError> {
    let normalized_folder = match filter.folder_prefix.as_deref().map(str::trim) {
        Some("") | None => None,
        Some(raw) => Some(RelativeFolderPath::parse(raw)?.as_str().to_owned()),
    };
    let normalized_tag_prefix_key = match filter.tag_prefix.as_deref().map(str::trim) {
        Some("") | None => None,
        Some(raw) => {
            let normalized = normalize_tag(raw).map_err(|error| CoreError::InvalidQuery {
                detail: error.to_string(),
            })?;
            Some(normalize_tag_key(&normalized))
        }
    };

    let snapshot = ReadSnapshotGuard::begin(connection)?;
    let (meta_sql, meta_params) = build_vault_file_tags_meta_query(
        normalized_folder.as_deref(),
        normalized_tag_prefix_key.as_deref(),
        filter.include_untagged,
    );
    let meta_rows: Vec<(String, Option<String>, FileTagSource)> = {
        let mut meta_stmt = connection.prepare(&meta_sql).map_err(wrap_sqlite_error)?;
        let rows = meta_stmt
            .query_map(params_from_iter(meta_params), |row| {
                let path: String = row.get(0)?;
                let sidecar: Option<String> = row.get(1)?;
                let source_raw: String = row.get(2)?;
                Ok((
                    path,
                    sidecar,
                    FileTagSource::from_str_name(&source_raw).unwrap_or(FileTagSource::None),
                ))
            })
            .map_err(wrap_sqlite_error)?;
        rows.collect::<Result<Vec<_>, _>>()
            .map_err(wrap_sqlite_error)?
    };

    if meta_rows.is_empty() {
        snapshot.finish()?;
        return Ok(VaultFileTagsListing {
            files: Vec::new(),
            index_status,
            tag_counts: Vec::new(),
        });
    }

    let mut tags_by_path: HashMap<String, Vec<String>> = HashMap::with_capacity(meta_rows.len());
    if normalized_tag_prefix_key.is_some() || !filter.include_untagged {
        load_tags_for_matched_paths(connection, &meta_rows, &mut tags_by_path)?;
    } else if let Some(folder) = normalized_folder.as_deref() {
        let (lower, upper) = folder_prefix_bounds(folder);
        let mut tag_stmt = connection
            .prepare(
                "SELECT relative_path, tag_display
                 FROM vault_file_tags
                 WHERE relative_path >= ?1 AND relative_path < ?2
                 ORDER BY relative_path ASC, tag_key ASC",
            )
            .map_err(wrap_sqlite_error)?;
        let rows = tag_stmt
            .query_map(params![lower, upper], |row| {
                Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
            })
            .map_err(wrap_sqlite_error)?;
        for row in rows {
            let (path, display) = row.map_err(wrap_sqlite_error)?;
            tags_by_path.entry(path).or_default().push(display);
        }
    } else {
        let mut tag_stmt = connection
            .prepare(
                "SELECT relative_path, tag_display
                 FROM vault_file_tags
                 ORDER BY relative_path ASC, tag_key ASC",
            )
            .map_err(wrap_sqlite_error)?;
        let rows = tag_stmt
            .query_map([], |row| {
                Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
            })
            .map_err(wrap_sqlite_error)?;
        for row in rows {
            let (path, display) = row.map_err(wrap_sqlite_error)?;
            tags_by_path.entry(path).or_default().push(display);
        }
    }
    snapshot.finish()?;

    let mut files = Vec::with_capacity(meta_rows.len());
    let mut rolled_up: BTreeMap<String, (String, usize)> = BTreeMap::new();
    let mut seen_ancestors_in_file: HashSet<String> = HashSet::new();

    for (relative_path, sidecar_path, source) in meta_rows {
        let file_tags = tags_by_path.remove(&relative_path).unwrap_or_default();
        seen_ancestors_in_file.clear();
        for tag in &file_tags {
            for ancestor in tag_ancestor_paths(tag) {
                let ancestor_key = normalize_tag_key(ancestor);
                if seen_ancestors_in_file.insert(ancestor_key.clone()) {
                    if let Some((_, count)) = rolled_up.get_mut(&ancestor_key) {
                        *count = count.saturating_add(1);
                    } else {
                        rolled_up.insert(ancestor_key, (ancestor.to_owned(), 1));
                    }
                }
            }
        }

        files.push(VaultFileTagSummary {
            relative_path,
            sidecar_path,
            source,
            tags: file_tags,
        });
    }

    let tag_counts = rolled_up
        .into_iter()
        .map(|(key, (tag, count))| VaultTagCount { count, key, tag })
        .collect();

    Ok(VaultFileTagsListing {
        files,
        index_status,
        tag_counts,
    })
}

/// Builds the `SQLite` query filtering `vault_file_metadata` by optional folder prefix, tag
/// prefix, and `include_untagged` predicate so `SQLite` uses range/tag indexes before returning rows.
fn build_vault_file_tags_meta_query(
    folder_prefix: Option<&str>,
    tag_prefix_key: Option<&str>,
    include_untagged: bool,
) -> (String, Vec<SqlValue>) {
    let mut sql = String::from(
        "SELECT m.relative_path, m.sidecar_path, m.tag_source
         FROM vault_file_metadata m",
    );
    let mut clauses: Vec<String> = Vec::new();
    let mut params_out: Vec<SqlValue> = Vec::new();

    if let Some(folder) = folder_prefix {
        let (lower, upper) = folder_prefix_bounds(folder);
        let p1 = params_out.len() + 1;
        let p2 = params_out.len() + 2;
        clauses.push(format!(
            "m.relative_path >= ?{p1} AND m.relative_path < ?{p2}"
        ));
        params_out.push(SqlValue::Text(lower));
        params_out.push(SqlValue::Text(upper));
    }

    if let Some(tag_key) = tag_prefix_key {
        let (lower, upper) = folder_prefix_bounds(tag_key);
        let p1 = params_out.len() + 1;
        let p2 = params_out.len() + 2;
        let p3 = params_out.len() + 3;
        clauses.push(format!(
            "EXISTS (SELECT 1 FROM vault_file_tags t \
             WHERE t.relative_path = m.relative_path \
               AND (t.tag_key = ?{p1} OR (t.tag_key >= ?{p2} AND t.tag_key < ?{p3})))"
        ));
        params_out.push(SqlValue::Text(tag_key.to_owned()));
        params_out.push(SqlValue::Text(lower));
        params_out.push(SqlValue::Text(upper));
    } else if !include_untagged {
        clauses.push(
            "EXISTS (SELECT 1 FROM vault_file_tags t WHERE t.relative_path = m.relative_path)"
                .to_owned(),
        );
    }

    if !clauses.is_empty() {
        sql.push_str(" WHERE ");
        sql.push_str(&clauses.join(" AND "));
    }
    sql.push_str(" ORDER BY m.relative_path ASC");
    (sql, params_out)
}

/// Loads `vault_file_tags` strictly for `matched_meta` paths in bounded `IN (?, ...)` chunks
/// using the `(relative_path, tag_key)` primary key so filtered listings never scan unmatched rows.
fn load_tags_for_matched_paths(
    connection: &Connection,
    matched_meta: &[(String, Option<String>, FileTagSource)],
    tags_by_path: &mut HashMap<String, Vec<String>>,
) -> Result<(), CoreError> {
    for chunk in matched_meta.chunks(TAG_SQL_CHUNK_SIZE) {
        let mut sql = String::with_capacity(130 + chunk.len().saturating_mul(2));
        sql.push_str(
            "SELECT relative_path, tag_display
             FROM vault_file_tags
             WHERE relative_path IN (",
        );
        for index in 0..chunk.len() {
            if index > 0 {
                sql.push(',');
            }
            sql.push('?');
        }
        sql.push_str(") ORDER BY relative_path ASC, tag_key ASC");

        let mut stmt = connection.prepare(&sql).map_err(wrap_sqlite_error)?;
        let rows = stmt
            .query_map(
                params_from_iter(chunk.iter().map(|(path, _, _)| path.as_str())),
                |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?)),
            )
            .map_err(wrap_sqlite_error)?;
        for row in rows {
            let (path, display) = row.map_err(wrap_sqlite_error)?;
            tags_by_path.entry(path).or_default().push(display);
        }
    }
    Ok(())
}

/// Returns `true` when `stat` has strictly positive mtime and size (disallowing zero sentinels).
const fn is_valid_fast_path_stat(stat: FileStatSignature) -> bool {
    stat.mtime_ns > 0 && stat.size_bytes > 0
}

/// Returns `true` when an indexed media row strictly matches `entry` with valid positive stats
/// for both the media file and any companion `.xmp` sidecar.
fn image_row_matches_fast_path(
    indexed: &IndexedImageStatRow,
    entry: &DiscoveredImageEntry,
) -> bool {
    if !is_valid_fast_path_stat(indexed.file_stat) || indexed.file_stat != entry.image_stat {
        return false;
    }
    match (
        indexed.sidecar_path.as_deref(),
        indexed.sidecar_stat,
        entry.sidecar.as_ref(),
    ) {
        (None, None, None) => true,
        (Some(indexed_path), Some(indexed_stat), Some((_, current_path, current_stat))) => {
            indexed_path == current_path.as_str()
                && is_valid_fast_path_stat(indexed_stat)
                && indexed_stat == *current_stat
        }
        _ => false,
    }
}

/// Resolves the vault image path paired with a vault-relative `.xmp` sidecar using `SQLite`
/// `vault_file_metadata` (and fallback path stem check) when an `.xmp` file changes externally.
pub(super) fn find_image_paths_referencing_sidecar(
    connection: &Connection,
    sidecar_rel: &str,
) -> Result<Vec<String>, CoreError> {
    let mut stmt = connection
        .prepare("SELECT relative_path FROM vault_file_metadata WHERE sidecar_path = ?1")
        .map_err(wrap_sqlite_error)?;
    let rows = stmt
        .query_map(params![sidecar_rel], |row| row.get::<_, String>(0))
        .map_err(wrap_sqlite_error)?;
    rows.collect::<Result<Vec<_>, _>>()
        .map_err(wrap_sqlite_error)
}

/// Loads all existing indexed image stat rows into memory for incremental change partitioning.
fn load_indexed_image_stats(
    transaction: &Transaction<'_>,
) -> Result<HashMap<String, IndexedImageStatRow>, CoreError> {
    let mut stmt = transaction
        .prepare(
            "SELECT relative_path, file_mtime_ns, file_size_bytes, sidecar_path,
                    sidecar_mtime_ns, sidecar_size_bytes
             FROM vault_file_metadata",
        )
        .map_err(wrap_sqlite_error)?;
    let mut map = HashMap::new();
    let rows = stmt
        .query_map([], |row| {
            let path: String = row.get(0)?;
            let file_mtime_ns: i64 = row.get(1)?;
            let file_size_bytes: i64 = row.get(2)?;
            let sidecar_path: Option<String> = row.get(3)?;
            let sidecar_mtime_ns: Option<i64> = row.get(4)?;
            let sidecar_size_bytes: Option<i64> = row.get(5)?;
            Ok((
                path,
                file_mtime_ns,
                file_size_bytes,
                sidecar_path,
                sidecar_mtime_ns,
                sidecar_size_bytes,
            ))
        })
        .map_err(wrap_sqlite_error)?;

    for row in rows {
        let (path, mtime, size, sidecar_path, s_mtime, s_size) = row.map_err(wrap_sqlite_error)?;
        let sidecar_stat = match (s_mtime, s_size) {
            (Some(mtime_ns), Some(size_bytes)) => Some(FileStatSignature {
                mtime_ns,
                size_bytes,
            }),
            _ => None,
        };
        map.insert(
            path,
            IndexedImageStatRow {
                file_stat: FileStatSignature {
                    mtime_ns: mtime,
                    size_bytes: size,
                },
                sidecar_path,
                sidecar_stat,
            },
        );
    }
    Ok(map)
}

/// Extracts and inserts owned discovered image chunks in bounded `rayon` parallel batches.
pub(super) fn insert_extracted_chunks_in_tx(
    transaction: &Transaction<'_>,
    entries: &[DiscoveredImageEntry],
) -> Result<(), CoreError> {
    let refs: Vec<&DiscoveredImageEntry> = entries.iter().collect();
    insert_extracted_ref_chunks_in_tx(transaction, &refs)
}

/// Extracts and inserts borrowed discovered image chunks in bounded `rayon` parallel batches.
fn insert_extracted_ref_chunks_in_tx(
    transaction: &Transaction<'_>,
    entries: &[&DiscoveredImageEntry],
) -> Result<(), CoreError> {
    if entries.is_empty() {
        return Ok(());
    }
    let mut meta_stmt = prepare_meta_insert(transaction)?;
    let mut tag_stmt = prepare_tag_insert(transaction)?;

    for chunk in entries.chunks(INDEX_BATCH_SIZE) {
        let extracted: Vec<PreparedVaultFileTags> = run_bounded_parallel(|| {
            chunk
                .par_iter()
                .map(|entry| {
                    let sidecar_ref = entry
                        .sidecar
                        .as_ref()
                        .map(|(abs, rel, stat)| (abs.as_path(), rel.as_str(), *stat));
                    extract_vault_image_tags_from_paths(
                        &entry.image_abs,
                        &entry.image_rel,
                        entry.image_stat,
                        sidecar_ref,
                    )
                })
                .collect()
        });
        for prepared in &extracted {
            insert_single_prepared(&mut meta_stmt, &mut tag_stmt, prepared)?;
        }
    }
    Ok(())
}

/// Prepares the `vault_file_metadata` `INSERT` statement from `connection`'s statement cache.
fn prepare_meta_insert(connection: &Connection) -> Result<Statement<'_>, CoreError> {
    connection
        .prepare(
            "INSERT INTO vault_file_metadata
                (relative_path, relative_path_lower, file_mtime_ns, file_size_bytes,
                 sidecar_path, sidecar_mtime_ns, sidecar_size_bytes, tag_source)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
        )
        .map_err(wrap_sqlite_error)
}

/// Prepares the `vault_file_tags` `INSERT` statement from `connection`'s statement cache.
fn prepare_tag_insert(connection: &Connection) -> Result<Statement<'_>, CoreError> {
    connection
        .prepare(
            "INSERT INTO vault_file_tags (relative_path, tag_key, tag_display)
             VALUES (?1, ?2, ?3)",
        )
        .map_err(wrap_sqlite_error)
}

/// Inserts one [`PreparedVaultFileTags`] record and all its normalized tags.
fn insert_single_prepared(
    meta_stmt: &mut Statement<'_>,
    tag_stmt: &mut Statement<'_>,
    prepared: &PreparedVaultFileTags,
) -> Result<(), CoreError> {
    meta_stmt
        .execute(params![
            prepared.relative_path,
            prepared.relative_path_lower,
            prepared.file_stat.mtime_ns,
            prepared.file_stat.size_bytes,
            prepared.sidecar_path,
            prepared.sidecar_stat.map(|s| s.mtime_ns),
            prepared.sidecar_stat.map(|s| s.size_bytes),
            prepared.source.as_str(),
        ])
        .map_err(wrap_sqlite_error)?;

    for tag in &prepared.tags {
        let key = normalize_tag_key(tag);
        tag_stmt
            .execute(params![prepared.relative_path, key, tag])
            .map_err(wrap_sqlite_error)?;
    }
    Ok(())
}

/// Ensures `relative_path` is a valid non-empty vault path before executing indexed lookups.
pub(super) fn validate_lookup_relative_path(relative_path: &str) -> Result<String, CoreError> {
    Ok(RelativeVaultPath::parse(relative_path)?.as_str().to_owned())
}

#[cfg(test)]
mod tests {
    use super::super::schema::{INDEX_SECONDARY_INDEXES_SQL, INDEX_TABLES_SQL};
    use super::*;

    #[test]
    fn tag_queries_run_inside_read_snapshot_and_restore_autocommit() {
        let mut conn = Connection::open_in_memory().expect("open in-memory sqlite");
        conn.execute_batch(INDEX_TABLES_SQL).expect("init tables");
        conn.execute_batch(INDEX_SECONDARY_INDEXES_SQL)
            .expect("init indexes");

        let prepared = PreparedVaultFileTags {
            file_stat: FileStatSignature {
                mtime_ns: 1_700_000_000,
                size_bytes: 2_048,
            },
            relative_path: "photos/Sunset.jpg".to_owned(),
            relative_path_lower: "photos/sunset.jpg".to_owned(),
            sidecar_path: None,
            sidecar_stat: None,
            source: FileTagSource::Embedded,
            tags: vec!["Nature/Sunset".to_owned(), "Travel".to_owned()],
        };
        upsert_vault_file_tags_on_connection(&mut conn, &prepared).expect("upsert image tags");

        assert!(conn.is_autocommit());
        let detail = query_vault_file_tags_by_path(&conn, "photos/Sunset.jpg")
            .expect("query by path")
            .expect("existing image row");
        assert_eq!(detail.tags, vec!["Nature/Sunset", "Travel"]);
        assert!(conn.is_autocommit(), "snapshot must commit cleanly on hit");

        assert!(query_vault_file_tags_by_path(&conn, "photos/Missing.jpg")
            .expect("query missing")
            .is_none());
        assert!(conn.is_autocommit(), "snapshot must commit cleanly on miss");

        let listing = query_vault_file_tags_listing(
            &conn,
            &VaultFileTagFilter {
                folder_prefix: Some("photos".to_owned()),
                include_untagged: true,
                tag_prefix: None,
            },
            IndexHealthStatus::Current,
        )
        .expect("query listing");
        assert_eq!(listing.files.len(), 1);
        assert_eq!(listing.tag_counts.len(), 3);
        assert!(
            conn.is_autocommit(),
            "listing query must commit its snapshot cleanly"
        );

        let empty_listing = query_vault_file_tags_listing(
            &conn,
            &VaultFileTagFilter {
                folder_prefix: Some("nonexistent".to_owned()),
                include_untagged: false,
                tag_prefix: None,
            },
            IndexHealthStatus::Current,
        )
        .expect("query empty listing");
        assert_eq!(empty_listing.files.len(), 0);
        assert!(
            conn.is_autocommit(),
            "empty listing query must commit its snapshot cleanly"
        );
    }
}
