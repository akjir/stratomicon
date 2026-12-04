// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Disposable `SQLite` index layer with `rayon` parallel `.nom` scanning.

use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};

use rayon::prelude::{IntoParallelRefIterator, ParallelIterator};
use rusqlite::types::Value as SqlValue;
use rusqlite::{params, params_from_iter, Connection, OptionalExtension, Row, Transaction};
use stratomicon_library::rewrite_relative_path_prefix;

use crate::error::CoreError;
use crate::inline::to_plain_text;
use crate::model::{
    BacklinkEntry, BlockPayload, DocumentKind, DocumentSummary, IndexStats, NomBlock, NomDocument,
    OutgoingLinkEntry, PropertyEntry, QueryBlock,
};
use crate::nom_lexer::MAX_NOM_FILE_BYTES;
use crate::nom_parser::parse_nom_document;
use crate::runtime::{RelativeNomPath, NOM_EXTENSION};

/// Canonical filename of the disposable `SQLite` database inside `.stratomicon/`.
pub const INDEX_FILE_NAME: &str = "index.sqlite3";

/// Maximum number of documents returned by a single search or list query.
pub const MAX_SEARCH_RESULTS: usize = 200;

/// Maximum number of `.nom` files indexed in a single vault.
pub const MAX_VAULT_FILES: usize = 10_000;

/// DDL statements dropping obsolete disposable index tables during schema upgrades.
const INDEX_RESET_SQL: &str = "
PRAGMA foreign_keys = OFF;
DROP TABLE IF EXISTS links;
DROP TABLE IF EXISTS properties;
DROP TABLE IF EXISTS blocks;
DROP TABLE IF EXISTS document_tags;
DROP TABLE IF EXISTS documents;
PRAGMA foreign_keys = ON;
";

/// DDL statements initializing the disposable `SQLite` cache schema.
const INDEX_SCHEMA_SQL: &str = "
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS documents (
    id TEXT PRIMARY KEY,
    relative_path TEXT NOT NULL UNIQUE,
    kind TEXT NOT NULL,
    title_plain TEXT NOT NULL,
    template_id TEXT,
    block_count INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS document_tags (
    document_id TEXT NOT NULL,
    tag TEXT NOT NULL,
    PRIMARY KEY (document_id, tag),
    FOREIGN KEY (document_id) REFERENCES documents(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS blocks (
    document_id TEXT NOT NULL,
    block_id TEXT NOT NULL,
    block_type TEXT NOT NULL,
    position INTEGER NOT NULL,
    plain_text TEXT NOT NULL,
    PRIMARY KEY (document_id, block_id),
    FOREIGN KEY (document_id) REFERENCES documents(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS properties (
    document_id TEXT NOT NULL,
    block_id TEXT NOT NULL,
    property_key TEXT NOT NULL,
    value_raw TEXT NOT NULL,
    value_plain TEXT NOT NULL,
    FOREIGN KEY (document_id) REFERENCES documents(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS links (
    source_doc_id TEXT NOT NULL,
    source_block_id TEXT,
    source_field TEXT NOT NULL,
    target_doc_id TEXT NOT NULL,
    target_block_id TEXT,
    label TEXT,
    FOREIGN KEY (source_doc_id) REFERENCES documents(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_documents_template ON documents(template_id);
CREATE INDEX IF NOT EXISTS idx_document_tags_tag ON document_tags(tag);
CREATE INDEX IF NOT EXISTS idx_properties_key ON properties(property_key, value_plain);
CREATE INDEX IF NOT EXISTS idx_links_source ON links(source_doc_id);
CREATE INDEX IF NOT EXISTS idx_links_target ON links(target_doc_id);
";

/// Current `PRAGMA user_version` for the disposable `SQLite` cache schema.
const INDEX_SCHEMA_VERSION: i64 = 2;

/// Query filter parameters applied when listing or searching indexed documents.
#[derive(Clone, Debug, Default, Eq, PartialEq)]
pub struct DocumentFilter {
    /// Optional document kind filter (`note` or `template`).
    pub kind: Option<DocumentKind>,
    /// Maximum number of documents to return (capped at 200).
    pub limit: Option<usize>,
    /// Optional property key filter paired with `property_value`.
    pub property_key: Option<String>,
    /// Optional property value filter paired with `property_key`.
    pub property_value: Option<String>,
    /// Optional case-insensitive substring query across titles, paths, tags, properties, and blocks.
    pub search_query: Option<String>,
    /// Optional exact tag filter.
    pub tag: Option<String>,
    /// Optional template identifier filter.
    pub template_id: Option<String>,
}

/// Parsed `.nom` file ready to be inserted into the disposable `SQLite` index.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct IndexedFileRecord {
    /// Parsed canonical `.nom` document.
    pub document: NomDocument,
    /// Validated relative `.nom` file path within the vault.
    pub relative_path: RelativeNomPath,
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

    /// Applies pre-validated `(document_id, new_relative_path)` rewrites inside one atomic transaction.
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
        for (document_id, new_relative_path) in updates {
            transaction
                .execute(
                    "UPDATE documents SET relative_path = ?1 WHERE id = ?2",
                    params![new_relative_path.as_str(), document_id],
                )
                .map_err(wrap_sqlite_error)?;
        }
        transaction.commit().map_err(wrap_sqlite_error)?;
        Ok(())
    }

    /// Returns the filesystem path of the active `SQLite` database file.
    #[must_use]
    pub fn database_path(&self) -> &Path {
        self.database_path.as_path()
    }

    /// Removes a single document and its associated rows from the index.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::IndexFailure`] if `SQLite` fails to delete the rows.
    pub fn delete_document(&mut self, document_id: &str) -> Result<(), CoreError> {
        let transaction = self.connection.transaction().map_err(wrap_sqlite_error)?;
        transaction
            .execute("DELETE FROM documents WHERE id = ?1", params![document_id])
            .map_err(wrap_sqlite_error)?;
        transaction.commit().map_err(wrap_sqlite_error)?;
        Ok(())
    }

    /// Executes a declarative `query` building block against the `SQLite` index.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::IndexFailure`] if the `SQLite` query fails.
    pub fn execute_query_block(
        &self,
        query: &QueryBlock,
    ) -> Result<Vec<DocumentSummary>, CoreError> {
        let filter = DocumentFilter {
            kind: query.filter_kind,
            limit: Some(usize::try_from(query.limit).unwrap_or(MAX_SEARCH_RESULTS)),
            property_key: query.filter_property_key.clone(),
            property_value: query.filter_property_value.clone(),
            search_query: None,
            tag: query.filter_tag.clone(),
            template_id: query.filter_template.clone(),
        };
        self.list_documents(&filter)
    }

    /// Looks up the stable document ID associated with a normalized relative `.nom` path.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::IndexFailure`] if the `SQLite` lookup fails.
    pub fn find_document_id_by_path(
        &self,
        relative_path: &str,
    ) -> Result<Option<String>, CoreError> {
        self.connection
            .query_row(
                "SELECT id FROM documents WHERE relative_path = ?1",
                params![relative_path],
                |row| row.get(0),
            )
            .optional()
            .map_err(wrap_sqlite_error)
    }

    /// Looks up the current relative `.nom` path for a stable document ID.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::IndexFailure`] if the `SQLite` lookup fails.
    pub fn find_relative_path(
        &self,
        document_id: &str,
    ) -> Result<Option<RelativeNomPath>, CoreError> {
        let raw_path: Option<String> = self
            .connection
            .query_row(
                "SELECT relative_path FROM documents WHERE id = ?1",
                params![document_id],
                |row| row.get(0),
            )
            .optional()
            .map_err(wrap_sqlite_error)?;

        match raw_path {
            Some(path_string) => RelativeNomPath::parse(&path_string).map(Some),
            None => Ok(None),
        }
    }

    /// Lists all incoming backlinks targeting `target_document_id`.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::IndexFailure`] if the `SQLite` lookup fails.
    pub fn get_backlinks(&self, target_document_id: &str) -> Result<Vec<BacklinkEntry>, CoreError> {
        let mut statement = self
            .connection
            .prepare(
                "SELECT
                    l.source_doc_id,
                    d.title_plain,
                    d.relative_path,
                    l.source_block_id,
                    l.source_field,
                    l.label
                 FROM links l
                 INNER JOIN documents d ON d.id = l.source_doc_id
                 WHERE l.target_doc_id = ?1
                 ORDER BY d.title_plain COLLATE NOCASE ASC, l.source_doc_id ASC, l.source_field ASC",
            )
            .map_err(wrap_sqlite_error)?;

        let rows = statement
            .query_map(params![target_document_id], map_backlink_row)
            .map_err(wrap_sqlite_error)?;

        collect_rows(rows)
    }

    /// Lists all outgoing interlinks emitted by `source_document_id` with live target resolution.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::IndexFailure`] if the `SQLite` lookup fails.
    pub fn get_outgoing_links(
        &self,
        source_document_id: &str,
    ) -> Result<Vec<OutgoingLinkEntry>, CoreError> {
        let mut statement = self
            .connection
            .prepare(
                "SELECT
                    l.source_block_id,
                    l.source_field,
                    l.target_doc_id,
                    l.target_block_id,
                    l.label,
                    d.title_plain,
                    d.relative_path
                 FROM links l
                 LEFT JOIN documents d ON d.id = l.target_doc_id
                 WHERE l.source_doc_id = ?1
                 ORDER BY l.rowid ASC",
            )
            .map_err(wrap_sqlite_error)?;

        let rows = statement
            .query_map(params![source_document_id], map_outgoing_link_row)
            .map_err(wrap_sqlite_error)?;

        collect_rows(rows)
    }

    /// Computes aggregate document, block, and interlink counts from the index.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::IndexFailure`] if the `SQLite` aggregation fails.
    pub fn get_stats(&self) -> Result<IndexStats, CoreError> {
        let document_count = query_count(&self.connection, "SELECT COUNT(*) FROM documents")?;
        let template_count = query_count(
            &self.connection,
            "SELECT COUNT(*) FROM documents WHERE kind = 'template'",
        )?;
        let block_count = query_count(&self.connection, "SELECT COUNT(*) FROM blocks")?;
        let link_count = query_count(&self.connection, "SELECT COUNT(*) FROM links")?;
        let broken_link_count = query_count(
            &self.connection,
            "SELECT COUNT(*) FROM links l
             LEFT JOIN documents d ON d.id = l.target_doc_id
             WHERE d.id IS NULL",
        )?;

        Ok(IndexStats {
            block_count,
            broken_link_count,
            document_count,
            link_count,
            template_count,
        })
    }

    /// Lists or searches indexed documents matching `filter`.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::IndexFailure`] if the `SQLite` query fails.
    pub fn list_documents(
        &self,
        filter: &DocumentFilter,
    ) -> Result<Vec<DocumentSummary>, CoreError> {
        let (sql_query, parameters) = build_list_documents_query(filter);
        let mut statement = self
            .connection
            .prepare(&sql_query)
            .map_err(wrap_sqlite_error)?;

        let rows = statement
            .query_map(params_from_iter(parameters), map_document_summary_row)
            .map_err(wrap_sqlite_error)?;

        let mut summaries = collect_rows(rows)?;
        attach_tags_to_summaries(&self.connection, &mut summaries)?;
        Ok(summaries)
    }

    /// Plans and validates relative-path updates for all indexed `.nom` files nested under `old_folder`.
    ///
    /// Rejects renames that would push any nested `.nom` path past [`crate::runtime::MAX_RELATIVE_PATH_BYTES`]
    /// or collide with an existing indexed `.nom` path outside the renamed subtree.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::InvalidFolderName`], [`CoreError::FolderAlreadyExists`], or
    /// [`CoreError::IndexFailure`].
    pub fn plan_folder_prefix_rename(
        &self,
        old_folder: &str,
        new_folder: &str,
    ) -> Result<Vec<(String, RelativeNomPath)>, CoreError> {
        let mut statement = self
            .connection
            .prepare("SELECT id, relative_path FROM documents ORDER BY id ASC")
            .map_err(wrap_sqlite_error)?;
        let rows = statement
            .query_map([], |row| {
                let id: String = row.get(0)?;
                let relative_path: String = row.get(1)?;
                Ok((id, relative_path))
            })
            .map_err(wrap_sqlite_error)?;

        let mut planned = Vec::new();
        let mut untouched_paths = HashSet::new();
        for pair_result in rows {
            let (document_id, relative_path) = pair_result.map_err(wrap_sqlite_error)?;
            if let Some(rewritten) =
                rewrite_relative_path_prefix(&relative_path, old_folder, new_folder)
            {
                let validated =
                    RelativeNomPath::parse(&rewritten).map_err(|_| CoreError::InvalidFolderName)?;
                planned.push((document_id, validated));
            } else {
                untouched_paths.insert(relative_path);
            }
        }

        for (_, next_path) in &planned {
            if untouched_paths.contains(next_path.as_str()) {
                return Err(CoreError::FolderAlreadyExists);
            }
        }
        Ok(planned)
    }

    /// Rebuilds the entire `SQLite` database from an in-memory set of parsed records.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::DuplicateDocumentId`] on duplicate IDs or [`CoreError::IndexFailure`]
    /// if the transaction fails.
    pub fn rebuild_from_records(
        &mut self,
        records: &[IndexedFileRecord],
    ) -> Result<IndexStats, CoreError> {
        ensure_unique_document_ids(records)?;

        let transaction = self.connection.transaction().map_err(wrap_sqlite_error)?;
        transaction
            .execute_batch(
                "DELETE FROM links;
                 DELETE FROM properties;
                 DELETE FROM blocks;
                 DELETE FROM document_tags;
                 DELETE FROM documents;",
            )
            .map_err(wrap_sqlite_error)?;

        for record in records {
            insert_document_in_transaction(&transaction, &record.relative_path, &record.document)?;
        }

        transaction.commit().map_err(wrap_sqlite_error)?;
        self.get_stats()
    }

    /// Scans `vault_root` for `.nom` files in parallel using `rayon` and rebuilds the index from scratch.
    ///
    /// Invalid `.nom` files (syntax, validation, UTF-8, size, or duplicate-ID conflicts after the
    /// first lexicographical path) are skipped from `SQLite` indexing so vaults stay openable and
    /// malformed files remain repairable in Raw mode while preserving deterministic rebuild parity.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] on directory traversal errors, file-count limit breaches, or `SQLite` failures.
    pub fn rebuild_from_vault_directory(
        &mut self,
        vault_root: &Path,
    ) -> Result<IndexStats, CoreError> {
        let discovered_files = discover_nom_files(vault_root)?;
        let parsed_options: Vec<Option<IndexedFileRecord>> = discovered_files
            .par_iter()
            .map(read_and_parse_discovered_file_lenient)
            .collect();

        let valid_records = deduplicate_parsed_records(parsed_options);
        self.rebuild_from_records(&valid_records)
    }

    /// Inserts or replaces a single document's rows inside the `SQLite` index.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when validation or `SQLite` persistence fails.
    pub fn upsert_document(
        &mut self,
        relative_path: &RelativeNomPath,
        document: &NomDocument,
    ) -> Result<(), CoreError> {
        document.validate()?;
        let transaction = self.connection.transaction().map_err(wrap_sqlite_error)?;
        transaction
            .execute("DELETE FROM documents WHERE id = ?1", params![&document.id])
            .map_err(wrap_sqlite_error)?;
        insert_document_in_transaction(&transaction, relative_path, document)?;
        transaction.commit().map_err(wrap_sqlite_error)?;
        Ok(())
    }
}

/// Discovered `.nom` file path pair awaiting parallel `rayon` parsing.
struct DiscoveredNomFile {
    absolute_path: PathBuf,
    relative_path: RelativeNomPath,
}

/// Loads all document tags in a single query and attaches them to `summaries`.
fn attach_tags_to_summaries(
    connection: &Connection,
    summaries: &mut [DocumentSummary],
) -> Result<(), CoreError> {
    if summaries.is_empty() {
        return Ok(());
    }

    let mut statement = connection
        .prepare("SELECT document_id, tag FROM document_tags ORDER BY document_id ASC, tag ASC")
        .map_err(wrap_sqlite_error)?;
    let rows = statement
        .query_map([], |row| {
            let document_id: String = row.get(0)?;
            let tag: String = row.get(1)?;
            Ok((document_id, tag))
        })
        .map_err(wrap_sqlite_error)?;

    let mut tag_map: HashMap<String, Vec<String>> = HashMap::new();
    for pair_result in rows {
        let (document_id, tag) = pair_result.map_err(wrap_sqlite_error)?;
        tag_map.entry(document_id).or_default().push(tag);
    }

    for summary in summaries {
        if let Some(tags) = tag_map.remove(&summary.id) {
            summary.tags = tags;
        }
    }
    Ok(())
}

/// Builds a parameterized `SELECT` query for [`VaultIndex::list_documents`].
fn build_list_documents_query(filter: &DocumentFilter) -> (String, Vec<SqlValue>) {
    let mut clauses: Vec<String> = Vec::new();
    let mut parameters: Vec<SqlValue> = Vec::new();

    if let Some(kind) = filter.kind {
        parameters.push(SqlValue::Text(kind.as_str().to_owned()));
        clauses.push(format!("d.kind = ?{}", parameters.len()));
    }
    if let Some(template_id) = &filter.template_id {
        parameters.push(SqlValue::Text(template_id.clone()));
        clauses.push(format!("d.template_id = ?{}", parameters.len()));
    }
    if let Some(tag) = &filter.tag {
        parameters.push(SqlValue::Text(tag.clone()));
        clauses.push(format!(
            "EXISTS (SELECT 1 FROM document_tags dt WHERE dt.document_id = d.id AND LOWER(dt.tag) = LOWER(?{}))",
            parameters.len()
        ));
    }
    append_property_clause(filter, &mut clauses, &mut parameters);
    append_search_clause(filter, &mut clauses, &mut parameters);

    let capped_limit = filter
        .limit
        .unwrap_or(MAX_SEARCH_RESULTS)
        .clamp(1, MAX_SEARCH_RESULTS);
    let limit_i64 = i64::try_from(capped_limit).unwrap_or(200);
    parameters.push(SqlValue::Integer(limit_i64));
    let limit_slot = parameters.len();

    let where_fragment = if clauses.is_empty() {
        String::new()
    } else {
        format!("WHERE {}", clauses.join(" AND "))
    };

    let sql = format!(
        "SELECT d.id, d.relative_path, d.kind, d.title_plain, d.template_id, d.block_count
         FROM documents d
         {where_fragment}
         ORDER BY d.kind ASC, d.title_plain COLLATE NOCASE ASC, d.id ASC
         LIMIT ?{limit_slot}"
    );
    (sql, parameters)
}

/// Appends an optional property key/value filter clause to the document list query.
fn append_property_clause(
    filter: &DocumentFilter,
    clauses: &mut Vec<String>,
    parameters: &mut Vec<SqlValue>,
) {
    let Some(property_key) = &filter.property_key else {
        return;
    };
    parameters.push(SqlValue::Text(property_key.clone()));
    let key_slot = parameters.len();

    if let Some(property_value) = &filter.property_value {
        parameters.push(SqlValue::Text(property_value.clone()));
        let value_slot = parameters.len();
        clauses.push(format!(
            "EXISTS (
                SELECT 1 FROM properties p
                WHERE p.document_id = d.id
                  AND p.property_key = ?{key_slot}
                  AND (LOWER(p.value_plain) = LOWER(?{value_slot}) OR LOWER(p.value_raw) = LOWER(?{value_slot}))
            )"
        ));
    } else {
        clauses.push(format!(
            "EXISTS (SELECT 1 FROM properties p WHERE p.document_id = d.id AND p.property_key = ?{key_slot})"
        ));
    }
}

/// Appends an optional escaped `LIKE` search filter clause across titles, paths, tags, properties, and blocks.
fn append_search_clause(
    filter: &DocumentFilter,
    clauses: &mut Vec<String>,
    parameters: &mut Vec<SqlValue>,
) {
    let Some(raw_query) = &filter.search_query else {
        return;
    };
    let trimmed = raw_query.trim();
    if trimmed.is_empty() {
        return;
    }

    let pattern = format!("%{}%", escape_like_pattern(&trimmed.to_lowercase()));
    parameters.push(SqlValue::Text(pattern));
    let slot = parameters.len();
    clauses.push(format!(
        "(
            LOWER(d.title_plain) LIKE ?{slot} ESCAPE '\\'
            OR LOWER(d.id) LIKE ?{slot} ESCAPE '\\'
            OR LOWER(d.relative_path) LIKE ?{slot} ESCAPE '\\'
            OR EXISTS (SELECT 1 FROM blocks b WHERE b.document_id = d.id AND LOWER(b.plain_text) LIKE ?{slot} ESCAPE '\\')
            OR EXISTS (SELECT 1 FROM document_tags dt WHERE dt.document_id = d.id AND LOWER(dt.tag) LIKE ?{slot} ESCAPE '\\')
            OR EXISTS (SELECT 1 FROM properties p WHERE p.document_id = d.id AND (LOWER(p.property_key) LIKE ?{slot} ESCAPE '\\' OR LOWER(p.value_plain) LIKE ?{slot} ESCAPE '\\'))
        )"
    ));
}

/// Collects mapped `SQLite` rows into a typed vector.
fn collect_rows<T, F>(rows: rusqlite::MappedRows<'_, F>) -> Result<Vec<T>, CoreError>
where
    F: FnMut(&Row<'_>) -> rusqlite::Result<T>,
{
    let mut output = Vec::new();
    for item in rows {
        output.push(item.map_err(wrap_sqlite_error)?);
    }
    Ok(output)
}

/// Retains valid parsed records in deterministic path order, skipping duplicate document IDs.
fn deduplicate_parsed_records(
    parsed_options: Vec<Option<IndexedFileRecord>>,
) -> Vec<IndexedFileRecord> {
    let mut seen_ids = HashSet::with_capacity(parsed_options.len());
    let mut valid_records = Vec::with_capacity(parsed_options.len());
    for record in parsed_options.into_iter().flatten() {
        if seen_ids.insert(record.document.id.clone()) {
            valid_records.push(record);
        }
    }
    valid_records
}

/// Discovers all non-hidden `.nom` files under `vault_root` using an explicit directory stack.
fn discover_nom_files(vault_root: &Path) -> Result<Vec<DiscoveredNomFile>, CoreError> {
    let mut pending_directories = vec![vault_root.to_path_buf()];
    let mut discovered = Vec::new();

    while let Some(directory) = pending_directories.pop() {
        scan_single_directory(
            vault_root,
            &directory,
            &mut pending_directories,
            &mut discovered,
        )?;
    }

    discovered.sort_by(|left, right| left.relative_path.cmp(&right.relative_path));
    Ok(discovered)
}

/// Ensures every record in a full rebuild has a distinct document identifier.
fn ensure_unique_document_ids(records: &[IndexedFileRecord]) -> Result<(), CoreError> {
    let mut seen = HashSet::with_capacity(records.len());
    for record in records {
        if !seen.insert(record.document.id.as_str()) {
            return Err(CoreError::DuplicateDocumentId);
        }
    }
    Ok(())
}

/// Escapes `SQLite` `LIKE` wildcard characters (`\`, `%`, `_`).
fn escape_like_pattern(raw_query: &str) -> String {
    let mut escaped = String::with_capacity(raw_query.len());
    for character in raw_query.chars() {
        if matches!(character, '\\' | '%' | '_') {
            escaped.push('\\');
        }
        escaped.push(character);
    }
    escaped
}

/// Inserts one document's metadata, tags, blocks, properties, and links inside an active transaction.
fn insert_document_in_transaction(
    transaction: &Transaction<'_>,
    relative_path: &RelativeNomPath,
    document: &NomDocument,
) -> Result<(), CoreError> {
    let block_count = i64::try_from(document.blocks.len()).unwrap_or(0);
    transaction
        .execute(
            "INSERT INTO documents (id, relative_path, kind, title_plain, template_id, block_count)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
            params![
                &document.id,
                relative_path.as_str(),
                document.kind.as_str(),
                relative_path.title(),
                document.template_id.as_deref(),
                block_count,
            ],
        )
        .map_err(wrap_sqlite_error)?;

    insert_document_tags(transaction, &document.id, &document.tags)?;
    insert_document_blocks(transaction, &document.id, &document.blocks)?;
    insert_document_links(transaction, document)?;
    Ok(())
}

/// Inserts all blocks and extracted property rows for a single document.
fn insert_document_blocks(
    transaction: &Transaction<'_>,
    document_id: &str,
    blocks: &[NomBlock],
) -> Result<(), CoreError> {
    for (position, block) in blocks.iter().enumerate() {
        let position_i64 = i64::try_from(position).unwrap_or(0);
        transaction
            .execute(
                "INSERT INTO blocks (document_id, block_id, block_type, position, plain_text)
                 VALUES (?1, ?2, ?3, ?4, ?5)",
                params![
                    document_id,
                    &block.id,
                    block.payload.type_name(),
                    position_i64,
                    block.payload.to_plain_text(),
                ],
            )
            .map_err(wrap_sqlite_error)?;

        if let BlockPayload::Properties { entries } = &block.payload {
            insert_property_entries(transaction, document_id, &block.id, entries)?;
        }
    }
    Ok(())
}

/// Inserts all extracted outgoing interlinks for a single document.
fn insert_document_links(
    transaction: &Transaction<'_>,
    document: &NomDocument,
) -> Result<(), CoreError> {
    let links = document.extract_all_links();
    for link in &links {
        transaction
            .execute(
                "INSERT INTO links (source_doc_id, source_block_id, source_field, target_doc_id, target_block_id, label)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
                params![
                    &document.id,
                    link.source_block_id.as_deref(),
                    &link.source_field,
                    &link.target_document_id,
                    link.target_block_id.as_deref(),
                    link.label.as_deref(),
                ],
            )
            .map_err(wrap_sqlite_error)?;
    }
    Ok(())
}

/// Inserts normalized tags for a single document.
fn insert_document_tags(
    transaction: &Transaction<'_>,
    document_id: &str,
    tags: &[String],
) -> Result<(), CoreError> {
    for tag in tags {
        let trimmed = tag.trim();
        if trimmed.is_empty() {
            continue;
        }
        transaction
            .execute(
                "INSERT OR IGNORE INTO document_tags (document_id, tag) VALUES (?1, ?2)",
                params![document_id, trimmed],
            )
            .map_err(wrap_sqlite_error)?;
    }
    Ok(())
}

/// Inserts indexed property entries for one `properties` building block.
fn insert_property_entries(
    transaction: &Transaction<'_>,
    document_id: &str,
    block_id: &str,
    entries: &[PropertyEntry],
) -> Result<(), CoreError> {
    for entry in entries {
        transaction
            .execute(
                "INSERT INTO properties (document_id, block_id, property_key, value_raw, value_plain)
                 VALUES (?1, ?2, ?3, ?4, ?5)",
                params![
                    document_id,
                    block_id,
                    &entry.key,
                    &entry.value,
                    to_plain_text(&entry.value),
                ],
            )
            .map_err(wrap_sqlite_error)?;
    }
    Ok(())
}

/// Maps a `SQLite` row into a [`BacklinkEntry`].
fn map_backlink_row(row: &Row<'_>) -> rusqlite::Result<BacklinkEntry> {
    Ok(BacklinkEntry {
        label: row.get(5)?,
        source_block_id: row.get(3)?,
        source_document_id: row.get(0)?,
        source_field: row.get(4)?,
        source_relative_path: row.get(2)?,
        source_title_plain: row.get(1)?,
    })
}

/// Maps a `SQLite` row into a [`DocumentSummary`].
fn map_document_summary_row(row: &Row<'_>) -> rusqlite::Result<DocumentSummary> {
    let raw_kind: String = row.get(2)?;
    let kind = DocumentKind::from_str_name(&raw_kind).unwrap_or(DocumentKind::Note);
    let raw_block_count: i64 = row.get(5)?;
    Ok(DocumentSummary {
        block_count: usize::try_from(raw_block_count).unwrap_or(0),
        id: row.get(0)?,
        kind,
        relative_path: row.get(1)?,
        tags: Vec::new(),
        template_id: row.get(4)?,
        title_plain: row.get(3)?,
    })
}

/// Maps a `SQLite` row into an [`OutgoingLinkEntry`].
fn map_outgoing_link_row(row: &Row<'_>) -> rusqlite::Result<OutgoingLinkEntry> {
    let target_title_plain: Option<String> = row.get(5)?;
    let target_relative_path: Option<String> = row.get(6)?;
    let resolved = target_relative_path.is_some();
    Ok(OutgoingLinkEntry {
        label: row.get(4)?,
        resolved,
        source_block_id: row.get(0)?,
        source_field: row.get(1)?,
        target_block_id: row.get(3)?,
        target_document_id: row.get(2)?,
        target_relative_path,
        target_title_plain,
    })
}

/// Executes a `SELECT COUNT(*)` query and converts it safely to `usize`.
fn query_count(connection: &Connection, sql: &str) -> Result<usize, CoreError> {
    let count: i64 = connection
        .query_row(sql, [], |row| row.get(0))
        .map_err(wrap_sqlite_error)?;
    Ok(usize::try_from(count).unwrap_or(0))
}

/// Reads and parses a single discovered `.nom` file, returning `None` when the file is malformed.
fn read_and_parse_discovered_file_lenient(
    discovered: &DiscoveredNomFile,
) -> Option<IndexedFileRecord> {
    let metadata = fs::metadata(&discovered.absolute_path).ok()?;
    let file_length = usize::try_from(metadata.len()).unwrap_or(usize::MAX);
    if file_length > MAX_NOM_FILE_BYTES {
        return None;
    }

    let source = fs::read_to_string(&discovered.absolute_path).ok()?;
    let document = parse_nom_document(&source).ok()?;
    Some(IndexedFileRecord {
        document,
        relative_path: discovered.relative_path.clone(),
    })
}

/// Scans direct children of `directory`, pushing non-hidden subdirectories and `.nom` files.
fn scan_single_directory(
    vault_root: &Path,
    directory: &Path,
    pending_directories: &mut Vec<PathBuf>,
    discovered: &mut Vec<DiscoveredNomFile>,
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

        let entry_path = entry.path();
        if file_type.is_dir() {
            pending_directories.push(entry_path);
        } else if file_type.is_file() && name_str.ends_with(NOM_EXTENSION) {
            record_discovered_file(vault_root, entry_path, discovered)?;
        }
    }
    Ok(())
}

/// Validates and records one discovered `.nom` file while enforcing [`MAX_VAULT_FILES`].
fn record_discovered_file(
    vault_root: &Path,
    entry_path: PathBuf,
    discovered: &mut Vec<DiscoveredNomFile>,
) -> Result<(), CoreError> {
    if discovered.len() >= MAX_VAULT_FILES {
        return Err(CoreError::VaultFileLimitExceeded {
            max_files: MAX_VAULT_FILES,
        });
    }
    let relative = entry_path
        .strip_prefix(vault_root)
        .map_err(|_| CoreError::InvalidRelativeNomPath)?;
    let Some(relative_str) = relative.to_str() else {
        return Err(CoreError::InvalidRelativeNomPath);
    };
    let relative_path = RelativeNomPath::parse(relative_str)?;
    discovered.push(DiscoveredNomFile {
        absolute_path: entry_path,
        relative_path,
    });
    Ok(())
}

/// Wraps a `rusqlite::Error` inside [`CoreError::IndexFailure`] preserving error source chaining.
fn wrap_sqlite_error(error: rusqlite::Error) -> CoreError {
    CoreError::IndexFailure(Box::new(error))
}

#[cfg(test)]
mod tests {
    use std::fs;
    use std::time::{SystemTime, UNIX_EPOCH};

    use super::*;
    use crate::model::{BlockPayload, NomBlock, PropertyEntry};
    use crate::nom_serializer::serialize_nom_document;

    fn unique_temp_dir(label: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("system clock after epoch")
            .as_nanos();
        let directory = std::env::temp_dir().join(format!("stratomicon-index-{label}-{nanos}"));
        fs::create_dir_all(&directory).expect("temp directory must be created");
        directory
    }

    fn write_sample_vault_files(temp_root: &Path) {
        let alpha = NomDocument {
            blocks: vec![
                NomBlock {
                    id: "blk-props".into(),
                    payload: BlockPayload::Properties {
                        entries: vec![PropertyEntry {
                            key: "status".into(),
                            value: "open".into(),
                        }],
                    },
                },
                NomBlock {
                    id: "blk-body".into(),
                    payload: BlockPayload::Text {
                        body: "Links to [[doc-beta|Beta doc]] and [[doc-missing]].".into(),
                    },
                },
            ],
            id: "doc-alpha".into(),
            kind: DocumentKind::Note,
            tags: vec!["task".into(), "core".into()],
            template_id: Some("tpl-task".into()),
        };
        let beta = NomDocument {
            blocks: vec![NomBlock {
                id: "blk-ref".into(),
                payload: BlockPayload::Text {
                    body: "Back to [[doc-alpha#blk-body]].".into(),
                },
            }],
            id: "doc-beta".into(),
            kind: DocumentKind::Note,
            tags: vec!["reference".into()],
            template_id: None,
        };

        fs::create_dir_all(temp_root.join("tasks")).expect("tasks subdir must be created");
        fs::write(
            temp_root.join("tasks/Alpha Task.nom"),
            serialize_nom_document(&alpha).expect("alpha must serialize"),
        )
        .expect("alpha file must write");
        fs::write(
            temp_root.join("Beta Reference.nom"),
            serialize_nom_document(&beta).expect("beta must serialize"),
        )
        .expect("beta file must write");
    }

    #[test]
    fn sqlite_index_supports_search_backlinks_queries_and_full_delete_rebuild_parity() {
        let temp_root = unique_temp_dir("parity");
        let database_path = temp_root.join(".stratomicon").join(INDEX_FILE_NAME);
        write_sample_vault_files(&temp_root);

        let mut index = VaultIndex::open(database_path.clone()).expect("index must open");
        let stats = index
            .rebuild_from_vault_directory(&temp_root)
            .expect("initial parallel rebuild must succeed");

        assert_eq!(stats.document_count, 2);
        assert_eq!(stats.block_count, 3);
        assert_eq!(stats.link_count, 3);
        assert_eq!(stats.broken_link_count, 1);

        let all_docs = index
            .list_documents(&DocumentFilter::default())
            .expect("list all must succeed");
        assert_eq!(all_docs.len(), 2);
        assert_eq!(all_docs[0].title_plain, "Alpha Task");
        assert_eq!(all_docs[1].title_plain, "Beta Reference");

        let searched = index
            .list_documents(&DocumentFilter {
                search_query: Some("beta doc".into()),
                ..DocumentFilter::default()
            })
            .expect("search must succeed");
        assert_eq!(searched.len(), 1);
        assert_eq!(searched[0].id, "doc-alpha");

        let searched_by_filename_title = index
            .list_documents(&DocumentFilter {
                search_query: Some("Beta Reference".into()),
                ..DocumentFilter::default()
            })
            .expect("search by filename title must succeed");
        assert_eq!(searched_by_filename_title.len(), 1);
        assert_eq!(searched_by_filename_title[0].id, "doc-beta");

        let open_tasks = index
            .execute_query_block(&QueryBlock {
                filter_kind: Some(DocumentKind::Note),
                filter_property_key: Some("status".into()),
                filter_property_value: Some("open".into()),
                filter_tag: Some("task".into()),
                filter_template: Some("tpl-task".into()),
                heading: "Open".into(),
                limit: 10,
            })
            .expect("query block must execute");
        assert_eq!(open_tasks.len(), 1);
        assert_eq!(open_tasks[0].id, "doc-alpha");
        assert_eq!(open_tasks[0].title_plain, "Alpha Task");

        let backlinks_to_beta = index
            .get_backlinks("doc-beta")
            .expect("backlinks must query");
        assert_eq!(backlinks_to_beta.len(), 1);
        assert_eq!(backlinks_to_beta[0].source_document_id, "doc-alpha");
        assert_eq!(backlinks_to_beta[0].source_title_plain, "Alpha Task");

        let outgoing_from_alpha = index
            .get_outgoing_links("doc-alpha")
            .expect("outgoing links must query");
        assert_eq!(outgoing_from_alpha.len(), 2);
        assert!(outgoing_from_alpha.iter().any(|link| {
            link.target_document_id == "doc-beta"
                && link.resolved
                && link.target_title_plain.as_deref() == Some("Beta Reference")
        }));
        assert!(outgoing_from_alpha
            .iter()
            .any(|link| link.target_document_id == "doc-missing" && !link.resolved));

        drop(index);
        fs::remove_file(&database_path).expect("disposable sqlite db must delete");

        let mut rebuilt_index =
            VaultIndex::open(database_path).expect("rebuilt index must recreate cleanly");
        let rebuilt_stats = rebuilt_index
            .rebuild_from_vault_directory(&temp_root)
            .expect("rebuild after deleting sqlite db must succeed");
        assert_eq!(rebuilt_stats, stats);
        assert_eq!(
            rebuilt_index
                .list_documents(&DocumentFilter::default())
                .expect("rebuilt list must match"),
            all_docs
        );
        assert_eq!(
            rebuilt_index
                .get_backlinks("doc-beta")
                .expect("rebuilt backlinks must match"),
            backlinks_to_beta
        );

        let _ = fs::remove_dir_all(&temp_root);
    }

    #[test]
    fn sqlite_index_rejects_duplicate_document_ids_and_skips_invalid_or_duplicate_files_on_disk() {
        let temp_root = unique_temp_dir("dup");
        let database_path = temp_root.join(".stratomicon").join(INDEX_FILE_NAME);
        let document = NomDocument {
            blocks: Vec::new(),
            id: "doc-duplicate".into(),
            kind: DocumentKind::Note,
            tags: Vec::new(),
            template_id: None,
        };
        let raw = serialize_nom_document(&document).expect("doc must serialize");
        fs::write(temp_root.join("one.nom"), &raw).expect("first file must write");
        fs::write(temp_root.join("two.nom"), &raw).expect("second file must write");
        fs::write(temp_root.join("broken.nom"), "BROKEN_SYNTAX\n").expect("broken file must write");

        let mut index = VaultIndex::open(database_path).expect("index must open");
        let duplicate_records = vec![
            IndexedFileRecord {
                document: document.clone(),
                relative_path: RelativeNomPath::parse("one.nom").expect("valid path"),
            },
            IndexedFileRecord {
                document,
                relative_path: RelativeNomPath::parse("two.nom").expect("valid path"),
            },
        ];
        assert!(matches!(
            index.rebuild_from_records(&duplicate_records),
            Err(CoreError::DuplicateDocumentId)
        ));

        let stats = index
            .rebuild_from_vault_directory(&temp_root)
            .expect("directory rebuild must skip malformed and duplicate-ID .nom files");
        assert_eq!(stats.document_count, 1);
        assert_eq!(
            index
                .find_relative_path("doc-duplicate")
                .expect("lookup must succeed")
                .map(|path| path.as_str().to_owned()),
            Some("one.nom".to_owned()),
            "first lexicographical path must deterministically win duplicate ID"
        );

        let _ = fs::remove_dir_all(&temp_root);
    }

    #[test]
    fn sqlite_index_upgrades_legacy_title_raw_schema_cleanly() {
        let temp_root = unique_temp_dir("legacy-schema");
        let database_path = temp_root.join(".stratomicon").join(INDEX_FILE_NAME);
        fs::create_dir_all(database_path.parent().expect("parent")).expect("create dir");
        {
            let legacy_conn = Connection::open(&database_path).expect("open legacy sqlite");
            legacy_conn
                .execute_batch(
                    "CREATE TABLE documents (
                        id TEXT PRIMARY KEY,
                        relative_path TEXT NOT NULL UNIQUE,
                        kind TEXT NOT NULL,
                        title_raw TEXT NOT NULL,
                        title_plain TEXT NOT NULL,
                        template_id TEXT,
                        block_count INTEGER NOT NULL
                    );",
                )
                .expect("create legacy documents table");
        }
        write_sample_vault_files(&temp_root);

        let mut index = VaultIndex::open(database_path).expect("open must upgrade legacy schema");
        let stats = index
            .rebuild_from_vault_directory(&temp_root)
            .expect("rebuild after legacy schema upgrade must succeed");
        assert_eq!(stats.document_count, 2);

        let _ = fs::remove_dir_all(&temp_root);
    }

    fn write_heading_vault_files(temp_root: &Path) {
        let guide = NomDocument {
            blocks: vec![
                NomBlock {
                    id: "blk-h1".into(),
                    payload: BlockPayload::Heading {
                        continuous: true,
                        level: 1,
                        numbered: true,
                        text: "System **Architecture** with [[doc-target|Target Spec]]".into(),
                    },
                },
                NomBlock {
                    id: "blk-h4".into(),
                    payload: BlockPayload::Heading {
                        continuous: false,
                        level: 4,
                        numbered: false,
                        text: "Subdetail `index_cache`".into(),
                    },
                },
            ],
            id: "doc-guide".into(),
            kind: DocumentKind::Note,
            tags: vec!["architecture".into()],
            template_id: None,
        };
        let target = NomDocument {
            blocks: Vec::new(),
            id: "doc-target".into(),
            kind: DocumentKind::Note,
            tags: Vec::new(),
            template_id: None,
        };

        fs::write(
            temp_root.join("Guide.nom"),
            serialize_nom_document(&guide).expect("guide must serialize"),
        )
        .expect("guide file must write");
        fs::write(
            temp_root.join("Target Spec.nom"),
            serialize_nom_document(&target).expect("target must serialize"),
        )
        .expect("target file must write");
    }

    #[test]
    fn sqlite_index_indexes_heading_text_interlinks_and_preserves_rebuild_parity() {
        let temp_root = unique_temp_dir("heading-parity");
        let database_path = temp_root.join(".stratomicon").join(INDEX_FILE_NAME);
        write_heading_vault_files(&temp_root);

        let mut index = VaultIndex::open(database_path.clone()).expect("index must open");
        let stats = index
            .rebuild_from_vault_directory(&temp_root)
            .expect("initial rebuild must succeed");
        assert_eq!(stats.document_count, 2);
        assert_eq!(stats.block_count, 2);
        assert_eq!(stats.link_count, 1);
        assert_eq!(stats.broken_link_count, 0);

        let search_by_heading = index
            .list_documents(&DocumentFilter {
                search_query: Some("index_cache".into()),
                ..DocumentFilter::default()
            })
            .expect("search over heading text must succeed");
        assert_eq!(search_by_heading.len(), 1);
        assert_eq!(search_by_heading[0].id, "doc-guide");

        let search_by_link_label = index
            .list_documents(&DocumentFilter {
                search_query: Some("system architecture".into()),
                ..DocumentFilter::default()
            })
            .expect("search over formatted heading text must succeed");
        assert_eq!(search_by_link_label.len(), 1);
        assert_eq!(search_by_link_label[0].id, "doc-guide");

        let backlinks = index
            .get_backlinks("doc-target")
            .expect("backlinks from heading must query");
        assert_eq!(backlinks.len(), 1);
        assert_eq!(backlinks[0].source_document_id, "doc-guide");
        assert_eq!(backlinks[0].source_block_id.as_deref(), Some("blk-h1"));
        assert_eq!(backlinks[0].source_field, "text");

        let outgoing = index
            .get_outgoing_links("doc-guide")
            .expect("outgoing links from heading must query");
        assert_eq!(outgoing.len(), 1);
        assert!(outgoing[0].resolved);
        assert_eq!(outgoing[0].target_document_id, "doc-target");

        drop(index);
        fs::remove_file(&database_path).expect("sqlite db must delete");

        let mut rebuilt = VaultIndex::open(database_path).expect("rebuilt index must open");
        let rebuilt_stats = rebuilt
            .rebuild_from_vault_directory(&temp_root)
            .expect("rebuild after delete must succeed");
        assert_eq!(rebuilt_stats, stats);
        assert_eq!(
            rebuilt
                .get_backlinks("doc-target")
                .expect("rebuilt backlinks must match"),
            backlinks
        );
        assert_eq!(
            rebuilt
                .get_outgoing_links("doc-guide")
                .expect("rebuilt outgoing links must match"),
            outgoing
        );

        let _ = fs::remove_dir_all(&temp_root);
    }
}
