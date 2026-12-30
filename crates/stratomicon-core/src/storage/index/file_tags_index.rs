// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Disposable `SQLite` v8 image metadata and hierarchical tag indexing, incremental stat-based
//! fast-path synchronization, and WAL-safe listing/prefix queries.

use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::fs::{self, DirEntry};
use std::path::{Path, PathBuf};

use rayon::prelude::{IntoParallelRefIterator, ParallelIterator};
use rusqlite::{params, Connection, OptionalExtension, Transaction};
use stratomicon_library::{
    fallback_xmp_sidecar_path, is_taggable_media_path, is_valid_relative_path_segment,
    is_xmp_sidecar_path, normalize_tag, normalize_tag_key, preferred_xmp_sidecar_path,
    rewrite_relative_path_prefix, tag_ancestor_paths, PathExclusionSet,
};

use crate::error::CoreError;
use crate::fs_util::{is_symlink_or_reparse_point, FileStatSignature};
use crate::index_health::IndexHealthStatus;
use crate::runtime::{RelativeFolderPath, RelativeVaultPath};
use crate::storage::file_tags::{
    extract_vault_image_tags_from_paths, FileTagSource, PreparedVaultFileTags, VaultFileTagDetail,
    VaultFileTagFilter, VaultFileTagSummary, VaultFileTagsListing, VaultTagCount,
};

use super::schema::{wrap_sqlite_error, INDEX_BATCH_SIZE, MAX_VAULT_FILES};

/// Discovered regular vault image file paired with its optional active companion `.xmp` sidecar.
struct DiscoveredImageEntry {
    image_abs: PathBuf,
    image_rel: String,
    image_stat: FileStatSignature,
    sidecar: Option<(PathBuf, String, FileStatSignature)>,
}

/// Stored `SQLite` stat fingerprint for one indexed image row used by incremental sync.
#[derive(Clone, Debug, Eq, PartialEq)]
struct IndexedImageStatRow {
    file_stat: FileStatSignature,
    sidecar_path: Option<String>,
    sidecar_stat: Option<FileStatSignature>,
}

/// Discovers all non-hidden, non-excluded taggable vault images and associates their active `.xmp`
/// sidecars (`<image>.<ext>.xmp` preferred, unambiguous `<stem>.xmp` fallback) in one bounded walk.
fn discover_vault_images_and_sidecars(
    vault_root: &Path,
    exclusions: &PathExclusionSet,
) -> Result<Vec<DiscoveredImageEntry>, CoreError> {
    let mut pending = vec![vault_root.to_path_buf()];
    let mut images: Vec<(PathBuf, String, FileStatSignature)> = Vec::new();
    let mut sidecars: HashMap<String, (PathBuf, FileStatSignature)> = HashMap::new();

    while let Some(directory) = pending.pop() {
        let Ok(read_dir) = fs::read_dir(&directory) else {
            continue;
        };
        for entry_result in read_dir {
            let Ok(entry) = entry_result else {
                continue;
            };
            let Ok(file_type) = entry.file_type() else {
                continue;
            };
            if is_symlink_type(file_type) {
                continue;
            }
            let entry_path = entry.path();
            let Some(file_name) = entry.file_name().to_str().map(str::to_owned) else {
                continue;
            };
            if !is_valid_relative_path_segment(&file_name) {
                continue;
            }
            let Ok(relative) = entry_path.strip_prefix(vault_root) else {
                continue;
            };
            let Some(relative_str) = relative.to_str() else {
                continue;
            };
            let normalized = relative_str.replace('\\', "/");

            if file_type.is_dir() {
                if !exclusions.is_dir_excluded(&normalized) {
                    pending.push(entry_path);
                }
                continue;
            }
            if !file_type.is_file() {
                continue;
            }

            if is_taggable_media_path(&normalized) {
                if exclusions.is_file_excluded(&normalized) {
                    continue;
                }
                if images.len() >= MAX_VAULT_FILES {
                    return Err(CoreError::VaultFileLimitExceeded {
                        max_files: MAX_VAULT_FILES,
                    });
                }
                if let Some(stat) = regular_entry_stat(&entry) {
                    images.push((entry_path, normalized, stat));
                }
            } else if is_xmp_sidecar_path(&normalized) && !exclusions.is_file_excluded(&normalized)
            {
                if let Some(stat) = regular_entry_stat(&entry) {
                    sidecars.insert(normalized, (entry_path, stat));
                }
            }
        }
    }

    // Count sibling images per `<folder>/<stem>` to ensure fallback `<stem>.xmp` is unambiguous.
    let mut stem_counts: HashMap<String, usize> = HashMap::new();
    for (_, image_rel, _) in &images {
        if let Some(fallback_rel) = fallback_xmp_sidecar_path(image_rel) {
            *stem_counts.entry(fallback_rel).or_insert(0) += 1;
        }
    }

    images.sort_unstable_by(|left, right| left.1.cmp(&right.1));
    let mut resolved = Vec::with_capacity(images.len());
    for (image_abs, image_rel, image_stat) in images {
        let preferred_rel = preferred_xmp_sidecar_path(&image_rel);
        let sidecar = if let Some((abs, stat)) = sidecars.get(&preferred_rel) {
            Some((abs.clone(), preferred_rel, *stat))
        } else if let Some(fallback_rel) = fallback_xmp_sidecar_path(&image_rel) {
            if stem_counts.get(&fallback_rel).copied().unwrap_or(0) == 1 {
                sidecars
                    .get(&fallback_rel)
                    .map(|(abs, stat)| (abs.clone(), fallback_rel, *stat))
            } else {
                None
            }
        } else {
            None
        };
        resolved.push(DiscoveredImageEntry {
            image_abs,
            image_rel,
            image_stat,
            sidecar,
        });
    }
    Ok(resolved)
}

/// Bulk-rebuilds `vault_file_metadata` and `vault_file_tags` inside an active `SQLite` transaction
/// using bounded `rayon` parallel extraction chunks.
pub(super) fn rebuild_vault_file_tags_in_tx(
    transaction: &Transaction<'_>,
    vault_root: &Path,
    exclusions: &PathExclusionSet,
) -> Result<(), CoreError> {
    transaction
        .execute_batch(
            "DELETE FROM vault_file_tags;
             DELETE FROM vault_file_metadata;",
        )
        .map_err(wrap_sqlite_error)?;

    let discovered = discover_vault_images_and_sidecars(vault_root, exclusions)?;
    insert_extracted_chunks_in_tx(transaction, &discovered)
}

/// Incrementally synchronizes `vault_file_metadata` and `vault_file_tags` inside `transaction`,
/// skipping unchanged images via `(file_mtime_ns, file_size_bytes, sidecar_path, sidecar_mtime_ns,
/// sidecar_size_bytes)` so warm opens perform zero image or XMP file opens.
///
/// Returns `Ok(true)` when any row changed in `SQLite`.
pub(super) fn sync_vault_file_tags_in_tx(
    transaction: &Transaction<'_>,
    vault_root: &Path,
    exclusions: &PathExclusionSet,
) -> Result<bool, CoreError> {
    let discovered = discover_vault_images_and_sidecars(vault_root, exclusions)?;
    let existing = load_indexed_image_stats(transaction)?;

    let mut live_paths: HashSet<&str> = HashSet::with_capacity(discovered.len());
    let mut to_extract: Vec<&DiscoveredImageEntry> = Vec::new();
    let mut to_delete: Vec<String> = Vec::new();

    for entry in &discovered {
        live_paths.insert(entry.image_rel.as_str());
        let expected_stat = IndexedImageStatRow {
            file_stat: entry.image_stat,
            sidecar_path: entry.sidecar.as_ref().map(|(_, rel, _)| rel.clone()),
            sidecar_stat: entry.sidecar.as_ref().map(|(_, _, stat)| *stat),
        };
        if existing.get(&entry.image_rel) != Some(&expected_stat) {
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
    transaction
        .execute(
            "DELETE FROM vault_file_metadata WHERE relative_path = ?1",
            params![prepared.relative_path],
        )
        .map_err(wrap_sqlite_error)?;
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
    connection
        .execute(
            "DELETE FROM vault_file_metadata WHERE relative_path = ?1",
            params![relative_path],
        )
        .map_err(wrap_sqlite_error)?;
    Ok(())
}

/// Deletes all image metadata and cascading tag rows strictly beneath `folder_prefix`.
pub(super) fn delete_vault_file_tags_under_folder_on_connection(
    connection: &mut Connection,
    folder_prefix: &str,
) -> Result<(), CoreError> {
    let prefix = format!("{folder_prefix}/");
    let upper = format!("{folder_prefix}0");
    connection
        .execute(
            "DELETE FROM vault_file_metadata WHERE relative_path >= ?1 AND relative_path < ?2",
            params![prefix, upper],
        )
        .map_err(wrap_sqlite_error)?;
    Ok(())
}

/// Rewrites `relative_path`, `relative_path_lower`, and `sidecar_path` for all indexed images under
/// `old_folder` when renaming or moving a vault folder.
pub(super) fn rename_vault_file_tags_folder_on_connection(
    connection: &mut Connection,
    old_folder: &str,
    new_folder: &str,
) -> Result<(), CoreError> {
    let prefix = format!("{old_folder}/");
    let upper = format!("{old_folder}0");
    let transaction = connection.transaction().map_err(wrap_sqlite_error)?;
    let rows: Vec<(String, Option<String>)> = {
        let mut stmt = transaction
            .prepare(
                "SELECT relative_path, sidecar_path
                 FROM vault_file_metadata
                 WHERE relative_path >= ?1 AND relative_path < ?2",
            )
            .map_err(wrap_sqlite_error)?;
        let iter = stmt
            .query_map(params![prefix, upper], |row| Ok((row.get(0)?, row.get(1)?)))
            .map_err(wrap_sqlite_error)?;
        iter.collect::<Result<Vec<_>, _>>()
            .map_err(wrap_sqlite_error)?
    };

    if !rows.is_empty() {
        // Temporarily drop foreign key cascading on PK update by reading tag pairs per moved image.
        let mut select_tags = transaction
            .prepare("SELECT tag_key, tag_display FROM vault_file_tags WHERE relative_path = ?1")
            .map_err(wrap_sqlite_error)?;
        let mut select_meta = transaction
            .prepare(
                "SELECT file_mtime_ns, file_size_bytes, sidecar_mtime_ns, sidecar_size_bytes, tag_source
                 FROM vault_file_metadata
                 WHERE relative_path = ?1",
            )
            .map_err(wrap_sqlite_error)?;

        let mut rewritten: Vec<PreparedVaultFileTags> = Vec::with_capacity(rows.len());
        for (old_rel, old_sidecar) in &rows {
            let Some(new_rel) = rewrite_relative_path_prefix(old_rel, old_folder, new_folder)
            else {
                continue;
            };
            let new_sidecar = old_sidecar
                .as_deref()
                .and_then(|s| rewrite_relative_path_prefix(s, old_folder, new_folder));
            let meta_row: (i64, i64, Option<i64>, Option<i64>, String) = select_meta
                .query_row(params![old_rel], |r| {
                    Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?))
                })
                .map_err(wrap_sqlite_error)?;
            let tags: Vec<String> = select_tags
                .query_map(params![old_rel], |r| r.get::<_, String>(1))
                .map_err(wrap_sqlite_error)?
                .collect::<Result<Vec<_>, _>>()
                .map_err(wrap_sqlite_error)?;
            let sidecar_stat = match (meta_row.2, meta_row.3) {
                (Some(mtime_ns), Some(size_bytes)) => Some(FileStatSignature {
                    mtime_ns,
                    size_bytes,
                }),
                _ => None,
            };
            rewritten.push(PreparedVaultFileTags {
                file_stat: FileStatSignature {
                    mtime_ns: meta_row.0,
                    size_bytes: meta_row.1,
                },
                relative_path_lower: new_rel.to_lowercase(),
                relative_path: new_rel,
                sidecar_path: new_sidecar,
                sidecar_stat,
                source: FileTagSource::from_str_name(&meta_row.4).unwrap_or(FileTagSource::None),
                tags,
            });
        }
        drop(select_tags);
        drop(select_meta);

        let mut delete_stmt = transaction
            .prepare("DELETE FROM vault_file_metadata WHERE relative_path = ?1")
            .map_err(wrap_sqlite_error)?;
        for (old_rel, _) in &rows {
            delete_stmt
                .execute(params![old_rel])
                .map_err(wrap_sqlite_error)?;
        }
        drop(delete_stmt);

        let mut meta_stmt = prepare_meta_insert(&transaction)?;
        let mut tag_stmt = prepare_tag_insert(&transaction)?;
        for prepared in &rewritten {
            insert_single_prepared(&mut meta_stmt, &mut tag_stmt, prepared)?;
        }
    }

    transaction.commit().map_err(wrap_sqlite_error)?;
    Ok(())
}

/// Queries a single vault image's indexed tags from a read-only or writable `SQLite` connection.
pub(super) fn query_vault_file_tags_by_path(
    connection: &Connection,
    relative_path: &str,
) -> Result<Option<VaultFileTagDetail>, CoreError> {
    let meta: Option<(Option<String>, String)> = connection
        .query_row(
            "SELECT sidecar_path, tag_source FROM vault_file_metadata WHERE relative_path = ?1",
            params![relative_path],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()
        .map_err(wrap_sqlite_error)?;

    let Some((sidecar_path, source_str)) = meta else {
        return Ok(None);
    };
    let mut stmt = connection
        .prepare(
            "SELECT tag_display FROM vault_file_tags WHERE relative_path = ?1 ORDER BY tag_key ASC",
        )
        .map_err(wrap_sqlite_error)?;
    let tags = stmt
        .query_map(params![relative_path], |row| row.get::<_, String>(0))
        .map_err(wrap_sqlite_error)?
        .collect::<Result<Vec<_>, _>>()
        .map_err(wrap_sqlite_error)?;

    Ok(Some(VaultFileTagDetail {
        relative_path: relative_path.to_owned(),
        sidecar_path,
        source: FileTagSource::from_str_name(&source_str).unwrap_or(FileTagSource::None),
        tags,
    }))
}

/// Queries all indexed vault images matching `filter` along with rolled-up hierarchical tag counts.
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

    let mut meta_stmt = connection
        .prepare(
            "SELECT relative_path, sidecar_path, tag_source
             FROM vault_file_metadata
             ORDER BY relative_path ASC",
        )
        .map_err(wrap_sqlite_error)?;
    let meta_rows: Vec<(String, Option<String>, FileTagSource)> = meta_stmt
        .query_map([], |row| {
            let path: String = row.get(0)?;
            let sidecar: Option<String> = row.get(1)?;
            let source_raw: String = row.get(2)?;
            Ok((
                path,
                sidecar,
                FileTagSource::from_str_name(&source_raw).unwrap_or(FileTagSource::None),
            ))
        })
        .map_err(wrap_sqlite_error)?
        .collect::<Result<Vec<_>, _>>()
        .map_err(wrap_sqlite_error)?;

    let mut tags_by_path: HashMap<String, Vec<String>> = HashMap::new();
    {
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

    let mut files = Vec::new();
    // Roll up deduplicated image paths per lowercase ancestor tag key.
    let mut rolled_up: BTreeMap<String, (String, BTreeSet<String>)> = BTreeMap::new();
    let folder_prefix_slash = normalized_folder
        .as_ref()
        .map(|folder| format!("{folder}/"));

    for (relative_path, sidecar_path, source) in meta_rows {
        if let Some(ref prefix) = folder_prefix_slash {
            if !relative_path.starts_with(prefix.as_str()) {
                continue;
            }
        }
        let file_tags = tags_by_path.remove(&relative_path).unwrap_or_default();
        if file_tags.is_empty() && !filter.include_untagged {
            continue;
        }
        if let Some(ref tag_prefix_key) = normalized_tag_prefix_key {
            let matched = file_tags.iter().any(|tag| {
                let key = normalize_tag_key(tag);
                key == *tag_prefix_key
                    || key
                        .strip_prefix(tag_prefix_key.as_str())
                        .is_some_and(|rest| rest.starts_with('/'))
            });
            if !matched {
                continue;
            }
        }

        for tag in &file_tags {
            for ancestor in tag_ancestor_paths(tag) {
                let ancestor_key = normalize_tag_key(ancestor);
                rolled_up
                    .entry(ancestor_key)
                    .or_insert_with(|| (ancestor.to_owned(), BTreeSet::new()))
                    .1
                    .insert(relative_path.clone());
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
        .map(|(key, (tag, paths))| VaultTagCount {
            count: paths.len(),
            key,
            tag,
        })
        .collect();

    Ok(VaultFileTagsListing {
        files,
        index_status,
        tag_counts,
    })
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
fn insert_extracted_chunks_in_tx(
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
        let extracted: Vec<PreparedVaultFileTags> = chunk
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
            .collect();
        for prepared in &extracted {
            insert_single_prepared(&mut meta_stmt, &mut tag_stmt, prepared)?;
        }
    }
    Ok(())
}

/// Prepares the `vault_file_metadata` `INSERT` statement.
fn prepare_meta_insert<'conn>(
    transaction: &'conn Transaction<'conn>,
) -> Result<rusqlite::Statement<'conn>, CoreError> {
    transaction
        .prepare(
            "INSERT INTO vault_file_metadata
                (relative_path, relative_path_lower, file_mtime_ns, file_size_bytes,
                 sidecar_path, sidecar_mtime_ns, sidecar_size_bytes, tag_source)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
        )
        .map_err(wrap_sqlite_error)
}

/// Prepares the `vault_file_tags` `INSERT` statement.
fn prepare_tag_insert<'conn>(
    transaction: &'conn Transaction<'conn>,
) -> Result<rusqlite::Statement<'conn>, CoreError> {
    transaction
        .prepare(
            "INSERT INTO vault_file_tags (relative_path, tag_key, tag_display)
             VALUES (?1, ?2, ?3)",
        )
        .map_err(wrap_sqlite_error)
}

/// Inserts one [`PreparedVaultFileTags`] record and all its normalized tags.
fn insert_single_prepared(
    meta_stmt: &mut rusqlite::Statement<'_>,
    tag_stmt: &mut rusqlite::Statement<'_>,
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

/// Reads non-symlink regular file metadata for a discovered directory entry.
fn regular_entry_stat(entry: &DirEntry) -> Option<FileStatSignature> {
    let metadata = entry.metadata().ok()?;
    if is_symlink_or_reparse_point(&metadata) || !metadata.file_type().is_file() {
        return None;
    }
    Some(FileStatSignature::from_metadata(&metadata))
}

/// Cross-platform symlink/reparse check on `DirEntry::file_type()`.
fn is_symlink_type(file_type: fs::FileType) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::FileTypeExt;
        file_type.is_symlink() || file_type.is_symlink_dir() || file_type.is_symlink_file()
    }
    #[cfg(not(windows))]
    {
        file_type.is_symlink()
    }
}

/// Ensures `relative_path` is a valid non-empty vault path before executing indexed lookups.
pub(super) fn validate_lookup_relative_path(relative_path: &str) -> Result<String, CoreError> {
    Ok(RelativeVaultPath::parse(relative_path)?.as_str().to_owned())
}
