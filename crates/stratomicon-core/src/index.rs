// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Universal, entity-blind disposable `SQLite` index layer (`INDEX_SCHEMA_VERSION = 3`)
//! with `rayon` parallel Layer 1 `NOM Base 1.0.0` scanning.

use std::collections::{BTreeMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};

use rayon::prelude::{IntoParallelRefIterator, ParallelIterator};
use rusqlite::types::Value as SqlValue;
use rusqlite::{
    params, params_from_iter, Connection, OptionalExtension, Row, Statement, Transaction,
};
use stratomicon_library::nom_base::model::MAX_FILE_BYTES;
use stratomicon_library::nom_base::{
    parse_nom_base_str, ArgumentToken, BlockMember, BlockNode, FieldNode, FileNode,
};
use stratomicon_library::{rewrite_relative_path_prefix, truncate_utf8, NomUtcTimestamp};

use crate::error::CoreError;
use crate::inline::to_plain_text;
use crate::model::{
    extract_block_plain_text, extract_file_links, BacklinkEntry, EntitySummary, IndexStats,
    LinkKind, OutgoingLinkEntry,
};
use crate::ruleset::CompiledRegistry;
use crate::runtime::{RelativeNomPath, NOM_EXTENSION};

/// Canonical filename of the disposable `SQLite` database inside `.stratomicon/`.
pub const INDEX_FILE_NAME: &str = "index.sqlite3";

/// Maximum block field argument rows indexed per `.nom` file to prevent pathological bloat.
pub const MAX_INDEXED_BLOCK_FIELDS_PER_FILE: usize = 8_192;

/// Maximum direct Entity fields indexed per `.nom` file.
pub const MAX_INDEXED_ENTITY_FIELDS: usize = 256;

/// Maximum links (`Inline` and `FieldRef`) indexed per `.nom` file.
pub const MAX_INDEXED_LINKS_PER_FILE: usize = 2_048;

/// Maximum UTF-8 bytes stored per indexed field value column (truncated cleanly at scalar boundary).
pub const MAX_INDEXED_VALUE_BYTES: usize = 1_024;

/// Maximum number of entities returned by a single search or list query.
pub const MAX_SEARCH_RESULTS: usize = 200;

/// Maximum number of `.nom` files indexed in a single vault.
pub const MAX_VAULT_FILES: usize = 10_000;

/// DDL statements dropping obsolete disposable index tables during schema upgrades.
const INDEX_RESET_SQL: &str = "
PRAGMA foreign_keys = OFF;
DROP TABLE IF EXISTS links;
DROP TABLE IF EXISTS block_fields;
DROP TABLE IF EXISTS blocks;
DROP TABLE IF EXISTS entity_fields;
DROP TABLE IF EXISTS entities;
DROP TABLE IF EXISTS properties;
DROP TABLE IF EXISTS document_tags;
DROP TABLE IF EXISTS documents;
PRAGMA foreign_keys = ON;
";

/// DDL statements initializing the universal rule-blind `SQLite` cache schema (`v3`).
const INDEX_SCHEMA_SQL: &str = "
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS entities (
    id TEXT PRIMARY KEY,
    relative_path TEXT NOT NULL UNIQUE,
    directive TEXT NOT NULL,
    title_plain TEXT NOT NULL,
    modified TEXT NOT NULL,
    block_count INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS entity_fields (
    entity_id TEXT NOT NULL,
    field_index INTEGER NOT NULL,
    field_name TEXT NOT NULL,
    arg_index INTEGER NOT NULL,
    token_kind TEXT NOT NULL,
    value_raw TEXT NOT NULL,
    value_plain TEXT NOT NULL,
    FOREIGN KEY (entity_id) REFERENCES entities(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS blocks (
    entity_id TEXT NOT NULL,
    block_path TEXT NOT NULL,
    parent_path TEXT,
    block_id TEXT NOT NULL,
    directive TEXT NOT NULL,
    position INTEGER NOT NULL,
    modified TEXT,
    plain_text TEXT NOT NULL,
    PRIMARY KEY (entity_id, block_path),
    FOREIGN KEY (entity_id) REFERENCES entities(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS block_fields (
    entity_id TEXT NOT NULL,
    block_path TEXT NOT NULL,
    block_directive TEXT NOT NULL,
    field_name TEXT NOT NULL,
    arg_index INTEGER NOT NULL,
    token_kind TEXT NOT NULL,
    value_raw TEXT NOT NULL,
    value_plain TEXT NOT NULL,
    FOREIGN KEY (entity_id) REFERENCES entities(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS links (
    source_entity_id TEXT NOT NULL,
    source_block_path TEXT,
    source_field TEXT NOT NULL,
    link_kind TEXT NOT NULL,
    target_entity_id TEXT NOT NULL,
    target_block_path TEXT,
    label TEXT,
    FOREIGN KEY (source_entity_id) REFERENCES entities(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_entities_directive ON entities(directive);
CREATE INDEX IF NOT EXISTS idx_entity_fields_lookup ON entity_fields(field_name, value_plain);
CREATE INDEX IF NOT EXISTS idx_entity_fields_entity ON entity_fields(entity_id, field_index, arg_index);
CREATE INDEX IF NOT EXISTS idx_blocks_directive ON blocks(directive);
CREATE INDEX IF NOT EXISTS idx_block_fields_lookup ON block_fields(block_directive, field_name, value_plain);
CREATE INDEX IF NOT EXISTS idx_links_source ON links(source_entity_id);
CREATE INDEX IF NOT EXISTS idx_links_target ON links(target_entity_id);
";

/// Current `PRAGMA user_version` for the disposable `SQLite` cache schema.
const INDEX_SCHEMA_VERSION: i64 = 3;

/// Universal query filter parameters applied when listing or searching indexed `.nom` entities.
#[derive(Clone, Debug, Default, Eq, PartialEq)]
pub struct EntityFilter {
    /// Optional Top-Level or Nested Block directive filter.
    pub block_directive: Option<String>,
    /// Optional block field name filter (optionally paired with `block_directive` and `block_field_value`).
    pub block_field_name: Option<String>,
    /// Optional block field plain-text value filter paired with `block_field_name`.
    pub block_field_value: Option<String>,
    /// Optional exact root `<entity_directive>` filter.
    pub directive: Option<String>,
    /// Optional direct Entity field name filter (optionally paired with `entity_field_value`).
    pub entity_field_name: Option<String>,
    /// Optional direct Entity field plain-text value filter paired with `entity_field_name`.
    pub entity_field_value: Option<String>,
    /// Maximum number of entities to return (capped at [`MAX_SEARCH_RESULTS`]).
    pub limit: Option<usize>,
    /// Optional case-insensitive substring query across titles, paths, entity fields, blocks, and block fields.
    pub search_query: Option<String>,
}

/// Parsed `.nom` file ready to be inserted into the disposable `SQLite` index.
#[derive(Clone, Debug, Eq, PartialEq)]
pub(crate) struct IndexedFileRecord {
    /// Decoded canonical Layer 1 `NOM Base 1.0.0` AST.
    pub(crate) file: FileNode,
    /// Validated relative `.nom` file path within the vault.
    pub(crate) relative_path: RelativeNomPath,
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
        Ok(Self {
            connection,
            database_path,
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
            let mut stmt = transaction
                .prepare("UPDATE entities SET relative_path = ?1, title_plain = ?2 WHERE id = ?3")
                .map_err(wrap_sqlite_error)?;
            for (entity_id, new_relative_path) in updates {
                stmt.execute(params![
                    new_relative_path.as_str(),
                    new_relative_path.title(),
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

    /// Removes a single entity and its cascaded field, block, and link rows from the index.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::IndexFailure`] if `SQLite` fails to delete the rows.
    pub fn delete_entity(&mut self, entity_id: &str) -> Result<(), CoreError> {
        let transaction = self.connection.transaction().map_err(wrap_sqlite_error)?;
        transaction
            .execute("DELETE FROM entities WHERE id = ?1", params![entity_id])
            .map_err(wrap_sqlite_error)?;
        transaction.commit().map_err(wrap_sqlite_error)?;
        Ok(())
    }

    /// Removes all indexed entities located directly or recursively inside `folder_prefix`.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::IndexFailure`] if `SQLite` fails to delete matching rows.
    pub fn delete_entities_in_folder(&mut self, folder_prefix: &str) -> Result<usize, CoreError> {
        let mut escaped = String::with_capacity(folder_prefix.len() + 2);
        for character in folder_prefix.chars() {
            if matches!(character, '\\' | '%' | '_') {
                escaped.push('\\');
            }
            escaped.push(character);
        }
        escaped.push_str("/%");

        let transaction = self.connection.transaction().map_err(wrap_sqlite_error)?;
        let deleted = transaction
            .execute(
                "DELETE FROM entities WHERE relative_path LIKE ?1 ESCAPE '\\'",
                params![escaped],
            )
            .map_err(wrap_sqlite_error)?;
        transaction.commit().map_err(wrap_sqlite_error)?;
        Ok(deleted)
    }

    /// Looks up the stable entity ID associated with a normalized relative `.nom` path.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::IndexFailure`] if the `SQLite` lookup fails.
    pub fn find_entity_id_by_path(&self, relative_path: &str) -> Result<Option<String>, CoreError> {
        self.connection
            .query_row(
                "SELECT id FROM entities WHERE relative_path = ?1",
                params![relative_path],
                |row| row.get(0),
            )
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
        let raw_path: Option<String> = self
            .connection
            .query_row(
                "SELECT relative_path FROM entities WHERE id = ?1",
                params![entity_id],
                |row| row.get(0),
            )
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

    /// Lists or searches indexed entities matching `filter`.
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

    /// Plans and validates relative-path updates for all indexed `.nom` files nested under `old_folder`.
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
        let prefix_pattern = format!("{}/%", escape_like_pattern(old_folder));
        let mut statement = self
            .connection
            .prepare(
                "SELECT id, relative_path
                 FROM entities
                 WHERE relative_path LIKE ?1 ESCAPE '\\'
                 ORDER BY relative_path ASC",
            )
            .map_err(wrap_sqlite_error)?;
        let rows = statement
            .query_map(params![prefix_pattern], |row| {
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

    /// Rebuilds the disposable `SQLite` cache from all `.nom` files under `vault_root` using `rayon`.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when directory scanning or `SQLite` indexing fails.
    pub fn rebuild_from_vault_directory(
        &mut self,
        vault_root: &Path,
        registry: &CompiledRegistry,
    ) -> Result<IndexStats, CoreError> {
        let discovered_paths = discover_nom_files(vault_root)?;
        let parsed_results: Vec<Option<IndexedFileRecord>> = discovered_paths
            .par_iter()
            .map(|(relative_path, absolute_path)| {
                parse_nom_file_for_index(relative_path, absolute_path)
            })
            .collect();

        let mut records = Vec::with_capacity(parsed_results.len());
        let mut seen_ids = HashSet::with_capacity(parsed_results.len());
        for maybe_record in parsed_results {
            let Some(record) = maybe_record else {
                continue;
            };
            if seen_ids.insert(record.file.entity.id.clone()) {
                records.push(record);
            }
        }
        self.replace_all_records(&records, registry)
    }

    /// Replaces all indexed rows atomically with `records` using `registry` for `FieldRef` link extraction.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::DuplicateEntityId`] or [`CoreError::IndexFailure`] on failure.
    pub(crate) fn replace_all_records(
        &mut self,
        records: &[IndexedFileRecord],
        registry: &CompiledRegistry,
    ) -> Result<IndexStats, CoreError> {
        let mut seen_ids = HashSet::with_capacity(records.len());
        for record in records {
            if !seen_ids.insert(record.file.entity.id.as_str()) {
                return Err(CoreError::DuplicateEntityId);
            }
        }

        let transaction = self.connection.transaction().map_err(wrap_sqlite_error)?;
        transaction
            .execute("DELETE FROM entities", [])
            .map_err(wrap_sqlite_error)?;
        {
            let mut statements = InsertStatements::prepare(&transaction)?;
            for record in records {
                statements.insert_entity(&record.relative_path, &record.file, registry)?;
            }
        }
        transaction.commit().map_err(wrap_sqlite_error)?;
        self.get_stats()
    }

    /// Inserts or replaces a single entity, its fields, block tree, and extracted links atomically.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::IndexFailure`] if `SQLite` fails to update the rows.
    pub fn upsert_entity(
        &mut self,
        relative_path: &RelativeNomPath,
        file: &FileNode,
        registry: &CompiledRegistry,
    ) -> Result<(), CoreError> {
        let transaction = self.connection.transaction().map_err(wrap_sqlite_error)?;
        transaction
            .execute(
                "DELETE FROM entities WHERE id = ?1",
                params![file.entity.id],
            )
            .map_err(wrap_sqlite_error)?;
        {
            let mut statements = InsertStatements::prepare(&transaction)?;
            statements.insert_entity(relative_path, file, registry)?;
        }
        transaction.commit().map_err(wrap_sqlite_error)?;
        Ok(())
    }
}

/// Reusable prepared `INSERT` statements shared across all records inside a single transaction.
struct InsertStatements<'conn> {
    block_fields: Statement<'conn>,
    blocks: Statement<'conn>,
    entities: Statement<'conn>,
    entity_fields: Statement<'conn>,
    links: Statement<'conn>,
}

impl<'conn> InsertStatements<'conn> {
    /// Prepares all five universal index `INSERT` statements once for `transaction`.
    fn prepare(transaction: &'conn Transaction<'conn>) -> Result<Self, CoreError> {
        let entities = transaction
            .prepare(
                "INSERT INTO entities (id, relative_path, directive, title_plain, modified, block_count)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
            )
            .map_err(wrap_sqlite_error)?;
        let entity_fields = transaction
            .prepare(
                "INSERT INTO entity_fields
                    (entity_id, field_index, field_name, arg_index, token_kind, value_raw, value_plain)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
            )
            .map_err(wrap_sqlite_error)?;
        let blocks = transaction
            .prepare(
                "INSERT INTO blocks
                    (entity_id, block_path, parent_path, block_id, directive, position, modified, plain_text)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
            )
            .map_err(wrap_sqlite_error)?;
        let block_fields = transaction
            .prepare(
                "INSERT INTO block_fields
                    (entity_id, block_path, block_directive, field_name, arg_index, token_kind, value_raw, value_plain)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
            )
            .map_err(wrap_sqlite_error)?;
        let links = transaction
            .prepare(
                "INSERT INTO links
                    (source_entity_id, source_block_path, source_field, link_kind, target_entity_id, target_block_path, label)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
            )
            .map_err(wrap_sqlite_error)?;
        Ok(Self {
            block_fields,
            blocks,
            entities,
            entity_fields,
            links,
        })
    }

    /// Inserts one complete [`FileNode`] into all universal tables using the prepared statements.
    fn insert_entity(
        &mut self,
        relative_path: &RelativeNomPath,
        file: &FileNode,
        registry: &CompiledRegistry,
    ) -> Result<(), CoreError> {
        let entity = &file.entity;
        let block_count = i64::try_from(entity.blocks.len()).unwrap_or(i64::MAX);
        self.entities
            .execute(params![
                entity.id,
                relative_path.as_str(),
                entity.directive,
                relative_path.title(),
                entity.modified.to_string(),
                block_count
            ])
            .map_err(wrap_sqlite_error)?;

        for (field_index, field) in entity
            .fields
            .iter()
            .take(MAX_INDEXED_ENTITY_FIELDS)
            .enumerate()
        {
            let field_idx_i64 = i64::try_from(field_index).unwrap_or(i64::MAX);
            insert_field_arguments(&mut self.entity_fields, &entity.id, field_idx_i64, field)?;
        }

        let flattened = flatten_entity_blocks(&entity.blocks);
        let mut indexed_block_fields: usize = 0;
        for item in &flattened {
            let full_plain_text = extract_block_plain_text(item.block);
            let plain_text = truncate_utf8(&full_plain_text, MAX_INDEXED_VALUE_BYTES);
            let modified_str = item.block.modified.map(|ts| ts.to_string());
            let position_i64 = i64::try_from(item.position).unwrap_or(i64::MAX);
            self.blocks
                .execute(params![
                    entity.id,
                    item.block_path,
                    item.parent_path,
                    item.block.id,
                    item.block.directive,
                    position_i64,
                    modified_str,
                    plain_text
                ])
                .map_err(wrap_sqlite_error)?;
            insert_single_block_fields(
                &mut self.block_fields,
                &entity.id,
                &item.block_path,
                item.block,
                &mut indexed_block_fields,
            )?;
        }

        let extracted_links = extract_file_links(file, registry, MAX_INDEXED_LINKS_PER_FILE);
        for link in extracted_links {
            self.links
                .execute(params![
                    entity.id,
                    link.source_block_path,
                    link.source_field,
                    link.link_kind.as_str(),
                    link.target_entity_id,
                    link.target_block_path,
                    link.label
                ])
                .map_err(wrap_sqlite_error)?;
        }
        Ok(())
    }
}

/// Flattened block metadata item ready for bounded `SQLite` insertion.
struct FlattenedBlock<'a> {
    block: &'a BlockNode,
    block_path: String,
    parent_path: Option<String>,
    position: usize,
}

/// Attaches ordered direct Entity `FieldNode`s from `entity_fields` onto each [`EntitySummary`].
fn attach_fields_to_summaries(
    connection: &Connection,
    summaries: &mut [EntitySummary],
) -> Result<(), CoreError> {
    if summaries.is_empty() {
        return Ok(());
    }
    let mut stmt = connection
        .prepare(
            "SELECT field_index, field_name, token_kind, value_raw
             FROM entity_fields
             WHERE entity_id = ?1
             ORDER BY field_index ASC, arg_index ASC",
        )
        .map_err(wrap_sqlite_error)?;

    for summary in summaries {
        let rows = stmt
            .query_map(params![summary.id], |row| {
                Ok((
                    row.get::<_, i64>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, String>(2)?,
                    row.get::<_, String>(3)?,
                ))
            })
            .map_err(wrap_sqlite_error)?;
        let raw_rows = collect_rows(rows)?;
        summary.fields = reconstruct_field_nodes(&raw_rows);
    }
    Ok(())
}

/// Builds the parameterized `SELECT` statement for [`VaultIndex::list_entities`].
fn build_list_entities_query(filter: &EntityFilter) -> (String, Vec<SqlValue>) {
    let mut query = String::from(
        "SELECT id, relative_path, directive, title_plain, modified, block_count FROM entities e WHERE 1 = 1",
    );
    let mut params_out: Vec<SqlValue> = Vec::new();

    if let Some(directive) = filter
        .directive
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
    {
        query.push_str(" AND e.directive = ?");
        params_out.push(SqlValue::Text(directive.to_owned()));
    }

    append_entity_field_filter(filter, &mut query, &mut params_out);
    append_block_filter(filter, &mut query, &mut params_out);
    append_search_query_filter(filter, &mut query, &mut params_out);

    query.push_str(" ORDER BY e.title_plain COLLATE NOCASE ASC, e.relative_path ASC LIMIT ?");
    let effective_limit = filter
        .limit
        .unwrap_or(MAX_SEARCH_RESULTS)
        .clamp(1, MAX_SEARCH_RESULTS);
    let limit_i64 = i64::try_from(effective_limit).unwrap_or(200);
    params_out.push(SqlValue::Integer(limit_i64));
    (query, params_out)
}

/// Appends optional `entity_field_name` / `entity_field_value` predicates to `query`.
fn append_entity_field_filter(
    filter: &EntityFilter,
    query: &mut String,
    params_out: &mut Vec<SqlValue>,
) {
    let Some(field_name) = filter
        .entity_field_name
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
    else {
        return;
    };
    query.push_str(
        " AND EXISTS (SELECT 1 FROM entity_fields ef WHERE ef.entity_id = e.id AND ef.field_name = ?",
    );
    params_out.push(SqlValue::Text(field_name.to_owned()));
    if let Some(field_value) = filter
        .entity_field_value
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
    {
        query.push_str(" AND LOWER(ef.value_plain) = LOWER(?)");
        params_out.push(SqlValue::Text(field_value.to_owned()));
    }
    query.push(')');
}

/// Appends optional `block_directive` / `block_field_name` / `block_field_value` predicates to `query`.
fn append_block_filter(filter: &EntityFilter, query: &mut String, params_out: &mut Vec<SqlValue>) {
    let block_dir = filter
        .block_directive
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty());
    let field_name = filter
        .block_field_name
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty());
    let field_value = filter
        .block_field_value
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty());

    if let Some(name) = field_name {
        query.push_str(
            " AND EXISTS (SELECT 1 FROM block_fields bf WHERE bf.entity_id = e.id AND bf.field_name = ?",
        );
        params_out.push(SqlValue::Text(name.to_owned()));
        if let Some(directive) = block_dir {
            query.push_str(" AND bf.block_directive = ?");
            params_out.push(SqlValue::Text(directive.to_owned()));
        }
        if let Some(value) = field_value {
            query.push_str(" AND LOWER(bf.value_plain) = LOWER(?)");
            params_out.push(SqlValue::Text(value.to_owned()));
        }
        query.push(')');
    } else if let Some(directive) = block_dir {
        query.push_str(
            " AND EXISTS (SELECT 1 FROM blocks b WHERE b.entity_id = e.id AND b.directive = ?)",
        );
        params_out.push(SqlValue::Text(directive.to_owned()));
    }
}

/// Appends optional case-insensitive full-text search predicate across titles, paths, fields, and blocks.
fn append_search_query_filter(
    filter: &EntityFilter,
    query: &mut String,
    params_out: &mut Vec<SqlValue>,
) {
    let Some(search) = filter
        .search_query
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
    else {
        return;
    };
    let like_pattern = format!("%{}%", escape_like_pattern(&search.to_lowercase()));
    query.push_str(
        " AND (
            LOWER(e.title_plain) LIKE ? ESCAPE '\\'
            OR LOWER(e.relative_path) LIKE ? ESCAPE '\\'
            OR LOWER(e.directive) LIKE ? ESCAPE '\\'
            OR EXISTS (SELECT 1 FROM entity_fields ef WHERE ef.entity_id = e.id AND LOWER(ef.value_plain) LIKE ? ESCAPE '\\')
            OR EXISTS (SELECT 1 FROM blocks b WHERE b.entity_id = e.id AND LOWER(b.plain_text) LIKE ? ESCAPE '\\')
            OR EXISTS (SELECT 1 FROM block_fields bf WHERE bf.entity_id = e.id AND (LOWER(bf.field_name) LIKE ? ESCAPE '\\' OR LOWER(bf.value_plain) LIKE ? ESCAPE '\\'))
        )",
    );
    for _ in 0..7 {
        params_out.push(SqlValue::Text(like_pattern.clone()));
    }
}

/// Collects mapped `rusqlite` rows into a `Vec`, translating `SQLite` failures into [`CoreError::IndexFailure`].
fn collect_rows<T>(
    rows: impl Iterator<Item = Result<T, rusqlite::Error>>,
) -> Result<Vec<T>, CoreError> {
    let mut output = Vec::new();
    for row_result in rows {
        output.push(row_result.map_err(wrap_sqlite_error)?);
    }
    Ok(output)
}

/// Discovers all non-hidden regular `.nom` files inside `vault_root` sorted by relative path.
fn discover_nom_files(vault_root: &Path) -> Result<Vec<(RelativeNomPath, PathBuf)>, CoreError> {
    let mut pending = vec![vault_root.to_path_buf()];
    let mut discovered = Vec::new();
    while let Some(directory) = pending.pop() {
        scan_dir_for_nom_files(vault_root, &directory, &mut pending, &mut discovered)?;
    }
    discovered.sort_by(|left, right| left.0.as_str().cmp(right.0.as_str()));
    Ok(discovered)
}

/// Escapes `%`, `_`, and `\` for safe parameterized `SQLite` `LIKE ... ESCAPE '\'` queries.
fn escape_like_pattern(raw: &str) -> String {
    let mut escaped = String::with_capacity(raw.len());
    for character in raw.chars() {
        if matches!(character, '%' | '_' | '\\') {
            escaped.push('\\');
        }
        escaped.push(character);
    }
    escaped
}

/// Flattens Top-Level Blocks and Nested Sub-Blocks iteratively into declaration order.
fn flatten_entity_blocks(top_blocks: &[BlockNode]) -> Vec<FlattenedBlock<'_>> {
    let mut flattened = Vec::with_capacity(top_blocks.len());
    let mut stack: Vec<(Option<String>, String, usize, &BlockNode)> = Vec::new();
    for (position, block) in top_blocks.iter().enumerate().rev() {
        stack.push((None, block.id.clone(), position, block));
    }
    while let Some((parent_path, block_path, position, block)) = stack.pop() {
        let mut child_subs = Vec::new();
        let mut child_pos: usize = 0;
        for member in &block.children {
            if let BlockMember::SubBlock(sub_block) = member {
                let sub_path = format!("{block_path}:{}", sub_block.id);
                child_subs.push((Some(block_path.clone()), sub_path, child_pos, sub_block));
                child_pos += 1;
            }
        }
        for child in child_subs.into_iter().rev() {
            stack.push(child);
        }
        flattened.push(FlattenedBlock {
            block,
            block_path,
            parent_path,
            position,
        });
    }
    flattened
}

/// Inserts arguments for one direct Entity [`FieldNode`] using a prepared `entity_fields` statement.
fn insert_field_arguments(
    stmt: &mut Statement<'_>,
    entity_id: &str,
    field_index: i64,
    field: &FieldNode,
) -> Result<(), CoreError> {
    for (arg_index, token) in field.arguments.iter().enumerate() {
        let arg_idx_i64 = i64::try_from(arg_index).unwrap_or(i64::MAX);
        let (kind_str, value_raw, value_plain) = index_token_columns(token);
        stmt.execute(params![
            entity_id,
            field_index,
            field.name,
            arg_idx_i64,
            kind_str,
            value_raw,
            value_plain
        ])
        .map_err(wrap_sqlite_error)?;
    }
    Ok(())
}

/// Inserts direct fields of one block node into `block_fields` while respecting `MAX_INDEXED_BLOCK_FIELDS_PER_FILE`.
fn insert_single_block_fields(
    field_stmt: &mut Statement<'_>,
    entity_id: &str,
    block_path: &str,
    block: &BlockNode,
    indexed_count: &mut usize,
) -> Result<(), CoreError> {
    for member in &block.children {
        if *indexed_count >= MAX_INDEXED_BLOCK_FIELDS_PER_FILE {
            return Ok(());
        }
        let BlockMember::Field(field) = member else {
            continue;
        };
        insert_block_field_arguments(
            field_stmt,
            entity_id,
            block_path,
            &block.directive,
            field,
            indexed_count,
        )?;
    }
    Ok(())
}

/// Inserts bounded arguments of one block [`FieldNode`] into `block_fields`.
fn insert_block_field_arguments(
    field_stmt: &mut Statement<'_>,
    entity_id: &str,
    block_path: &str,
    block_directive: &str,
    field: &FieldNode,
    indexed_count: &mut usize,
) -> Result<(), CoreError> {
    for (arg_index, token) in field.arguments.iter().enumerate() {
        if *indexed_count >= MAX_INDEXED_BLOCK_FIELDS_PER_FILE {
            return Ok(());
        }
        let arg_idx_i64 = i64::try_from(arg_index).unwrap_or(i64::MAX);
        let (kind_str, value_raw, value_plain) = index_token_columns(token);
        field_stmt
            .execute(params![
                entity_id,
                block_path,
                block_directive,
                field.name,
                arg_idx_i64,
                kind_str,
                value_raw,
                value_plain
            ])
            .map_err(wrap_sqlite_error)?;
        *indexed_count += 1;
    }
    Ok(())
}

/// Projects an [`ArgumentToken`] into bounded `(token_kind, value_raw, value_plain)` columns.
fn index_token_columns(token: &ArgumentToken) -> (&'static str, String, String) {
    match token {
        ArgumentToken::BareWord(raw) => {
            let capped = truncate_utf8(raw, MAX_INDEXED_VALUE_BYTES).to_owned();
            ("bare", capped.clone(), capped)
        }
        ArgumentToken::QuotedString(text) => {
            let raw_capped = truncate_utf8(text, MAX_INDEXED_VALUE_BYTES).to_owned();
            let plain = to_plain_text(text);
            let plain_capped = truncate_utf8(&plain, MAX_INDEXED_VALUE_BYTES).to_owned();
            ("quoted", raw_capped, plain_capped)
        }
    }
}

/// Maps one backlinks SQL row into [`BacklinkEntry`].
fn map_backlink_row(row: &Row<'_>) -> Result<BacklinkEntry, rusqlite::Error> {
    let raw_kind: String = row.get(5)?;
    let link_kind = LinkKind::from_str_name(&raw_kind).unwrap_or(LinkKind::Inline);
    Ok(BacklinkEntry {
        label: row.get(6)?,
        link_kind,
        source_block_path: row.get(3)?,
        source_entity_id: row.get(0)?,
        source_field: row.get(4)?,
        source_relative_path: row.get(2)?,
        source_title_plain: row.get(1)?,
    })
}

/// Maps one entity summary SQL row into [`EntitySummary`] (with empty `fields` attached afterward).
fn map_entity_summary_row(row: &Row<'_>) -> Result<EntitySummary, rusqlite::Error> {
    let raw_modified: String = row.get(4)?;
    let modified =
        NomUtcTimestamp::parse_strict(&raw_modified).unwrap_or_else(NomUtcTimestamp::now);
    let block_count_i64: i64 = row.get(5)?;
    Ok(EntitySummary {
        block_count: usize::try_from(block_count_i64).unwrap_or(0),
        directive: row.get(2)?,
        fields: Vec::new(),
        id: row.get(0)?,
        modified,
        relative_path: row.get(1)?,
        title_plain: row.get(3)?,
    })
}

/// Maps one outgoing-link SQL row into [`OutgoingLinkEntry`].
fn map_outgoing_link_row(row: &Row<'_>) -> Result<OutgoingLinkEntry, rusqlite::Error> {
    let raw_kind: String = row.get(2)?;
    let link_kind = LinkKind::from_str_name(&raw_kind).unwrap_or(LinkKind::Inline);
    Ok(OutgoingLinkEntry {
        label: row.get(5)?,
        link_kind,
        source_block_path: row.get(0)?,
        source_field: row.get(1)?,
        target_block_path: row.get(4)?,
        target_entity_id: row.get(3)?,
        target_relative_path: row.get(7)?,
        target_title_plain: row.get(6)?,
    })
}

/// Reads and Layer-1-parses one `.nom` file for parallel vault indexing, skipping corrupt/oversized files.
fn parse_nom_file_for_index(
    relative_path: &RelativeNomPath,
    absolute_path: &Path,
) -> Option<IndexedFileRecord> {
    let metadata = fs::metadata(absolute_path).ok()?;
    let length = usize::try_from(metadata.len()).unwrap_or(usize::MAX);
    if length > MAX_FILE_BYTES {
        return None;
    }
    let raw_nom = fs::read_to_string(absolute_path).ok()?;
    let file = parse_nom_base_str(&raw_nom).ok()?;
    Some(IndexedFileRecord {
        file,
        relative_path: relative_path.clone(),
    })
}

/// Executes a single `COUNT(*)` query returning `usize`.
fn query_count(connection: &Connection, sql: &str) -> Result<usize, CoreError> {
    let count: i64 = connection
        .query_row(sql, [], |row| row.get(0))
        .map_err(wrap_sqlite_error)?;
    Ok(usize::try_from(count).unwrap_or(0))
}

/// Computes deterministic per-directive entity counts (`GROUP BY directive ORDER BY directive ASC`).
fn query_directive_counts(connection: &Connection) -> Result<BTreeMap<String, usize>, CoreError> {
    let mut statement = connection
        .prepare(
            "SELECT directive, COUNT(*) FROM entities GROUP BY directive ORDER BY directive ASC",
        )
        .map_err(wrap_sqlite_error)?;
    let rows = statement
        .query_map([], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, i64>(1)?))
        })
        .map_err(wrap_sqlite_error)?;
    let mut counts = BTreeMap::new();
    for pair in collect_rows(rows)? {
        counts.insert(pair.0, usize::try_from(pair.1).unwrap_or(0));
    }
    Ok(counts)
}

/// Reconstructs ordered direct [`FieldNode`]s from sorted `(field_index, field_name, token_kind, value_raw)` rows.
fn reconstruct_field_nodes(raw_rows: &[(i64, String, String, String)]) -> Vec<FieldNode> {
    let mut fields: Vec<FieldNode> = Vec::new();
    let mut current_index: Option<i64> = None;

    for (field_index, field_name, token_kind, value_raw) in raw_rows {
        let token = if token_kind == "bare" {
            ArgumentToken::BareWord(value_raw.clone())
        } else {
            ArgumentToken::QuotedString(value_raw.clone())
        };
        if current_index == Some(*field_index) {
            if let Some(last) = fields.last_mut() {
                last.arguments.push(token);
            }
        } else {
            current_index = Some(*field_index);
            fields.push(FieldNode {
                argument_spans: Vec::new(),
                arguments: vec![token],
                name: field_name.clone(),
                span: None,
            });
        }
    }
    fields
}

/// Scans one directory for non-hidden `.nom` files and subdirectories while enforcing [`MAX_VAULT_FILES`].
fn scan_dir_for_nom_files(
    vault_root: &Path,
    directory: &Path,
    pending: &mut Vec<PathBuf>,
    discovered: &mut Vec<(RelativeNomPath, PathBuf)>,
) -> Result<(), CoreError> {
    for entry_result in fs::read_dir(directory)? {
        let entry = entry_result?;
        let file_type = entry.file_type()?;
        if file_type.is_symlink() {
            continue;
        }
        let file_name = entry.file_name();
        let Some(name_str) = file_name.to_str() else {
            continue;
        };
        if name_str.starts_with('.') {
            continue;
        }
        let path = entry.path();
        if file_type.is_dir() {
            pending.push(path);
        } else if file_type.is_file() && name_str.ends_with(NOM_EXTENSION) {
            record_nom_file_candidate(vault_root, path, discovered)?;
        }
    }
    Ok(())
}

/// Validates and records one discovered `.nom` file candidate enforcing [`MAX_VAULT_FILES`].
fn record_nom_file_candidate(
    vault_root: &Path,
    entry_path: PathBuf,
    discovered: &mut Vec<(RelativeNomPath, PathBuf)>,
) -> Result<(), CoreError> {
    if discovered.len() >= MAX_VAULT_FILES {
        return Err(CoreError::VaultFileLimitExceeded {
            max_files: MAX_VAULT_FILES,
        });
    }
    let Ok(relative) = entry_path.strip_prefix(vault_root) else {
        return Ok(());
    };
    let Some(relative_str) = relative.to_str() else {
        return Ok(());
    };
    if let Ok(validated) = RelativeNomPath::parse(relative_str) {
        discovered.push((validated, entry_path));
    }
    Ok(())
}

/// Wraps a `rusqlite` error into [`CoreError::IndexFailure`].
fn wrap_sqlite_error(error: rusqlite::Error) -> CoreError {
    CoreError::IndexFailure(Box::new(error))
}

#[cfg(test)]
mod tests {
    use std::time::{SystemTime, UNIX_EPOCH};

    use crate::ruleset::{compile, RulesetInput, RulesetOrigin};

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
        let mut index = VaultIndex::open(db_path.clone()).expect("open sqlite v3");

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
            .upsert_entity(&root_path, &root_board, &registry)
            .expect("upsert root");
        index
            .upsert_entity(&child_path, &child_board, &registry)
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
                block_field_value: Some("open".to_owned()),
                directive: Some("acme_board".to_owned()),
                ..EntityFilter::default()
            })
            .expect("filter by custom block field");
        assert_eq!(open_cards.len(), 1);
        assert_eq!(open_cards[0].id, "4bOaRd0001");
        assert_eq!(open_cards[0].fields.len(), 1);
        assert_eq!(open_cards[0].fields[0].name, "tags");

        let _ = fs::remove_dir_all(db_path.parent().expect("parent"));
    }
}
