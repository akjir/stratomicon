// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Universal `SQLite` v6 index schema (`FTS5` trigram search, typed field values, revision,
//! Layer 2 validation diagnostics), DDL, filter/record types, and `.nom` directory discovery helpers.

use std::fs::{self, DirEntry};
use std::path::{Path, PathBuf};

use rusqlite::functions::FunctionFlags;
use rusqlite::types::Value as SqlValue;
use rusqlite::{params, Connection, Statement, Transaction};

use crate::error::CoreError;
use crate::fs_util::FileStatSignature;
use crate::nom::{EntityLink, EntitySummary};
use crate::runtime::{strip_nom_extension, RelativeNomPath};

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
pub const MAX_VAULT_FILES: usize = 250_000;

/// Maximum number of `.nom` files parsed in one parallel indexing batch to bound peak heap usage.
#[cfg(target_os = "android")]
pub(super) const INDEX_BATCH_SIZE: usize = 64;

/// Maximum number of `.nom` files parsed in one parallel indexing batch to bound peak heap usage.
#[cfg(not(target_os = "android"))]
pub(super) const INDEX_BATCH_SIZE: usize = 256;

/// Maximum UTF-8 bytes concatenated into one entity's `entity_search_fts.body_text` column.
pub(super) const MAX_FTS_BODY_BYTES: usize = 128 * 1024;

/// Disposable `SQLite` cache connection pragmas applied immediately after opening on Android.
#[cfg(target_os = "android")]
pub(super) const INDEX_CONNECTION_PRAGMAS_SQL: &str = "
PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;
PRAGMA temp_store = MEMORY;
PRAGMA cache_size = -4000;
PRAGMA mmap_size = 0;
PRAGMA busy_timeout = 5000;
PRAGMA foreign_keys = ON;
";

/// Disposable `SQLite` cache connection pragmas applied immediately after opening on desktop.
#[cfg(not(target_os = "android"))]
pub(super) const INDEX_CONNECTION_PRAGMAS_SQL: &str = "
PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;
PRAGMA temp_store = MEMORY;
PRAGMA cache_size = -16000;
PRAGMA busy_timeout = 5000;
PRAGMA foreign_keys = ON;
";

/// Read-only `SQLite` WAL connection pragmas applied to pooled parallel reader handles on Android.
#[cfg(target_os = "android")]
pub(super) const INDEX_READ_ONLY_PRAGMAS_SQL: &str = "
PRAGMA query_only = ON;
PRAGMA temp_store = MEMORY;
PRAGMA cache_size = -2000;
PRAGMA mmap_size = 0;
PRAGMA busy_timeout = 5000;
";

/// Read-only `SQLite` WAL connection pragmas applied to pooled parallel reader handles on desktop.
#[cfg(not(target_os = "android"))]
pub(super) const INDEX_READ_ONLY_PRAGMAS_SQL: &str = "
PRAGMA query_only = ON;
PRAGMA temp_store = MEMORY;
PRAGMA cache_size = -4000;
PRAGMA busy_timeout = 5000;
";

/// DDL statements dropping obsolete disposable index tables during schema upgrades.
pub(super) const INDEX_RESET_SQL: &str = "
PRAGMA foreign_keys = OFF;
DROP TRIGGER IF EXISTS trg_entities_after_delete;
DROP TABLE IF EXISTS entity_search_fts;
DROP TABLE IF EXISTS index_meta;
DROP TABLE IF EXISTS entity_diagnostics;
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

/// Core table, `FTS5`, and delete-trigger DDL for the universal `SQLite` cache schema (`v6`)
/// without secondary B-tree indexes so staging rebuilds can bulk-load rows before indexing.
pub(super) const INDEX_TABLES_SQL: &str = "
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS index_meta (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS entities (
    id TEXT PRIMARY KEY,
    relative_path TEXT NOT NULL UNIQUE,
    directive TEXT NOT NULL,
    title_plain TEXT NOT NULL,
    modified TEXT NOT NULL,
    block_count INTEGER NOT NULL,
    file_mtime_ns INTEGER NOT NULL DEFAULT 0,
    file_size_bytes INTEGER NOT NULL DEFAULT 0,
    revision TEXT NOT NULL DEFAULT '',
    validation_status TEXT NOT NULL DEFAULT 'unrecognized_entity',
    validation_error_count INTEGER NOT NULL DEFAULT 0,
    validation_warning_count INTEGER NOT NULL DEFAULT 0,
    has_validation_errors INTEGER NOT NULL DEFAULT 0,
    has_missing_required_fields INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS entity_fields (
    entity_id TEXT NOT NULL,
    field_index INTEGER NOT NULL,
    field_name TEXT NOT NULL,
    arg_index INTEGER NOT NULL,
    token_kind TEXT NOT NULL,
    value_raw TEXT NOT NULL,
    value_plain TEXT NOT NULL,
    value_num NUMERIC,
    value_bool INTEGER,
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
    field_index INTEGER NOT NULL DEFAULT 0,
    field_name TEXT NOT NULL,
    arg_index INTEGER NOT NULL,
    token_kind TEXT NOT NULL,
    value_raw TEXT NOT NULL,
    value_plain TEXT NOT NULL,
    value_num NUMERIC,
    value_bool INTEGER,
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

CREATE TABLE IF NOT EXISTS entity_diagnostics (
    entity_id TEXT NOT NULL,
    diagnostic_index INTEGER NOT NULL,
    severity TEXT NOT NULL,
    code TEXT NOT NULL,
    address TEXT NOT NULL,
    top_block_id TEXT,
    field_name TEXT,
    line INTEGER NOT NULL,
    message TEXT NOT NULL,
    FOREIGN KEY (entity_id) REFERENCES entities(id) ON DELETE CASCADE
);

CREATE VIRTUAL TABLE IF NOT EXISTS entity_search_fts USING fts5(
    title_plain,
    relative_path,
    directive,
    body_text,
    tokenize = 'trigram'
);

CREATE TRIGGER IF NOT EXISTS trg_entities_after_delete
AFTER DELETE ON entities BEGIN
    DELETE FROM entity_search_fts WHERE rowid = OLD.rowid;
END;
";

/// Secondary B-tree index DDL (`29` indexes) applied immediately on normal open or after bulk row
/// insertion during off-lock staging rebuilds.
pub(super) const INDEX_SECONDARY_INDEXES_SQL: &str = "
CREATE INDEX IF NOT EXISTS idx_entities_modified ON entities(modified DESC, id ASC);
CREATE INDEX IF NOT EXISTS idx_entities_directive_modified ON entities(directive, modified DESC, id ASC);
CREATE INDEX IF NOT EXISTS idx_entities_validation ON entities(has_validation_errors, has_missing_required_fields, id);
CREATE INDEX IF NOT EXISTS idx_entities_title_nocase ON entities(title_plain COLLATE NOCASE, relative_path, id);
CREATE INDEX IF NOT EXISTS idx_entities_directive_title_nocase ON entities(directive, title_plain COLLATE NOCASE, relative_path, id);
CREATE INDEX IF NOT EXISTS idx_entity_fields_lookup ON entity_fields(field_name, value_plain, entity_id);
CREATE INDEX IF NOT EXISTS idx_entity_fields_lookup_nocase ON entity_fields(field_name, value_plain COLLATE NOCASE, entity_id);
CREATE INDEX IF NOT EXISTS idx_entity_fields_num ON entity_fields(field_name, value_num, entity_id) WHERE value_num IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_entity_fields_bool ON entity_fields(field_name, value_bool, entity_id) WHERE value_bool IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_entity_fields_entity ON entity_fields(entity_id, field_index, arg_index);
CREATE INDEX IF NOT EXISTS idx_entity_fields_entity_name ON entity_fields(entity_id, field_name, field_index, arg_index, value_plain, value_num, value_bool);
CREATE INDEX IF NOT EXISTS idx_blocks_top_modified ON blocks(modified DESC, entity_id ASC, position ASC, block_id ASC) WHERE parent_path IS NULL AND modified IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_blocks_top_directive_modified ON blocks(directive, modified DESC, entity_id ASC, position ASC, block_id ASC) WHERE parent_path IS NULL;
CREATE INDEX IF NOT EXISTS idx_blocks_top_order ON blocks(entity_id, position, block_id) WHERE parent_path IS NULL;
CREATE INDEX IF NOT EXISTS idx_blocks_entity_directive ON blocks(entity_id, directive);
CREATE INDEX IF NOT EXISTS idx_block_fields_block ON block_fields(entity_id, block_path, field_index, arg_index);
CREATE INDEX IF NOT EXISTS idx_block_fields_block_name ON block_fields(entity_id, block_path, field_name, field_index, arg_index, value_plain, value_num, value_bool);
CREATE INDEX IF NOT EXISTS idx_block_fields_lookup ON block_fields(block_directive, field_name, value_plain, entity_id, block_path);
CREATE INDEX IF NOT EXISTS idx_block_fields_name_nocase ON block_fields(field_name, value_plain COLLATE NOCASE, entity_id, block_path);
CREATE INDEX IF NOT EXISTS idx_block_fields_num ON block_fields(field_name, value_num, entity_id, block_path) WHERE value_num IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_block_fields_bool ON block_fields(field_name, value_bool, entity_id, block_path) WHERE value_bool IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_block_fields_entity_lookup ON block_fields(entity_id, field_name, block_directive, value_plain COLLATE NOCASE);
CREATE INDEX IF NOT EXISTS idx_links_source_target ON links(source_entity_id, target_entity_id, source_block_path);
CREATE INDEX IF NOT EXISTS idx_links_target_source ON links(target_entity_id, source_entity_id, target_block_path);
CREATE INDEX IF NOT EXISTS idx_links_target_block ON links(target_entity_id, target_block_path, source_entity_id) WHERE target_block_path IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_links_source_block ON links(source_entity_id, source_block_path, target_entity_id) WHERE source_block_path IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_entity_diagnostics_entity ON entity_diagnostics(entity_id, top_block_id, severity, code);
CREATE INDEX IF NOT EXISTS idx_entity_diagnostics_top_severity ON entity_diagnostics(severity, entity_id, top_block_id) WHERE top_block_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_entity_diagnostics_top_code ON entity_diagnostics(code, entity_id, top_block_id) WHERE top_block_id IS NOT NULL;
";

/// Current `PRAGMA user_version` for the disposable `SQLite` cache schema.
pub(super) const INDEX_SCHEMA_VERSION: i64 = 6;

/// Metadata key storing the active [`stratomicon_ruleset::CompiledRegistry`] fingerprint in `index_meta`.
pub(super) const RULESET_FINGERPRINT_META_KEY: &str = "ruleset_fingerprint";

/// Universal query filter parameters applied when listing or searching indexed `.nom` entities.
#[derive(Clone, Debug, Default, Eq, PartialEq)]
pub struct EntityFilter {
    /// Optional Top-Level or Nested Block directive filter.
    pub block_directive: Option<String>,
    /// Optional block field name filter (optionally paired with `block_directive` and `block_field_value`).
    pub block_field_name: Option<String>,
    /// Optional block field plain-text value filter paired with `block_field_name`.
    pub block_field_value: Option<String>,
    /// Optional opaque pagination cursor (`"offset:<N>"`) taking precedence over `offset` when present.
    pub cursor: Option<String>,
    /// Optional exact root `<entity_directive>` filter.
    pub directive: Option<String>,
    /// Optional direct Entity field name filter (optionally paired with `entity_field_value`).
    pub entity_field_name: Option<String>,
    /// Optional direct Entity field plain-text value filter paired with `entity_field_name`.
    pub entity_field_value: Option<String>,
    /// Maximum number of entities to return (capped at [`MAX_SEARCH_RESULTS`]).
    pub limit: Option<usize>,
    /// Optional zero-based result offset applied after deterministic ordering.
    pub offset: Option<usize>,
    /// Optional case-insensitive substring query across titles, paths, entity fields, blocks, and block fields.
    pub search_query: Option<String>,
}

/// Paginated slice of indexed `.nom` entity summaries with deterministic continuation metadata.
#[derive(Clone, Debug, Default, Eq, PartialEq)]
pub struct EntityPage {
    /// True when additional matching entities exist beyond this page.
    pub has_more: bool,
    /// Ordered entity summaries belonging to this page.
    pub items: Vec<EntitySummary>,
    /// Effective clamped page size applied to this query.
    pub limit: usize,
    /// Opaque continuation cursor for the next page (`None` when `has_more` is false).
    pub next_cursor: Option<String>,
    /// Zero-based offset of the next page (`None` when `has_more` is false).
    pub next_offset: Option<usize>,
    /// Zero-based offset applied to this page.
    pub offset: usize,
    /// Total number of matching entities across all pages.
    pub total_count: usize,
}

/// Encodes a deterministic zero-based pagination offset into an opaque cursor token (`"offset:<N>"`).
#[must_use]
pub(crate) fn encode_offset_cursor(offset: usize) -> String {
    format!("offset:{offset}")
}

/// Resolves an effective pagination offset from optional `cursor` (taking precedence) or `offset`.
///
/// # Errors
///
/// Returns [`CoreError::InvalidIdentifier`] when a non-empty `cursor` is malformed.
pub(crate) fn resolve_pagination_offset(
    cursor: Option<&str>,
    offset: Option<usize>,
) -> Result<usize, CoreError> {
    if let Some(raw_cursor) = cursor.map(str::trim).filter(|value| !value.is_empty()) {
        let Some(digits) = raw_cursor.strip_prefix("offset:") else {
            return Err(CoreError::InvalidIdentifier);
        };
        if digits.is_empty() || !digits.bytes().all(|byte| byte.is_ascii_digit()) {
            return Err(CoreError::InvalidIdentifier);
        }
        return digits
            .parse::<usize>()
            .map_err(|_| CoreError::InvalidIdentifier);
    }
    Ok(offset.unwrap_or(0))
}

/// Lightweight indexed `.nom` path, entity ID, and directive projection without field rows.
#[derive(Clone, Debug, Eq, PartialEq)]
pub(crate) struct EntityPathMetadata {
    /// Root `<entity_directive>` name.
    pub(crate) directive: String,
    /// Immutable 10-character Base62 `<entity_id>`.
    pub(crate) id: String,
    /// Normalized relative `.nom` file path inside the vault.
    pub(crate) relative_path: String,
}

/// Discovered non-hidden `.nom` file candidate paired with its filesystem stat signature.
#[derive(Clone, Debug, Eq, PartialEq)]
pub(super) struct DiscoveredNomFile {
    /// Absolute path on disk.
    pub(super) absolute_path: PathBuf,
    /// Validated relative `.nom` path within the vault.
    pub(super) relative_path: RelativeNomPath,
    /// Last-modified timestamp and byte length observed during directory discovery.
    pub(super) stat: FileStatSignature,
}

/// Reusable prepared `INSERT` statements shared across all records inside a single transaction.
pub(super) struct InsertStatements<'conn> {
    block_fields: Statement<'conn>,
    blocks: Statement<'conn>,
    entities: Statement<'conn>,
    entity_diagnostics: Statement<'conn>,
    entity_fields: Statement<'conn>,
    entity_search_fts: Statement<'conn>,
    links: Statement<'conn>,
}

impl<'conn> InsertStatements<'conn> {
    /// Prepares all seven universal index `INSERT` statements once for `transaction`.
    pub(super) fn prepare(transaction: &'conn Transaction<'conn>) -> Result<Self, CoreError> {
        let entities = transaction
            .prepare(
                "INSERT INTO entities
                    (id, relative_path, directive, title_plain, modified, block_count,
                     file_mtime_ns, file_size_bytes, revision, validation_status,
                     validation_error_count, validation_warning_count,
                     has_validation_errors, has_missing_required_fields)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14)",
            )
            .map_err(wrap_sqlite_error)?;
        let entity_fields = transaction
            .prepare(
                "INSERT INTO entity_fields
                    (entity_id, field_index, field_name, arg_index, token_kind,
                     value_raw, value_plain, value_num, value_bool)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
            )
            .map_err(wrap_sqlite_error)?;
        let entity_search_fts = transaction
            .prepare(
                "INSERT INTO entity_search_fts
                    (rowid, title_plain, relative_path, directive, body_text)
                 VALUES (?1, ?2, ?3, ?4, ?5)",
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
                    (entity_id, block_path, block_directive, field_index, field_name, arg_index,
                     token_kind, value_raw, value_plain, value_num, value_bool)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)",
            )
            .map_err(wrap_sqlite_error)?;
        let links = transaction
            .prepare(
                "INSERT INTO links
                    (source_entity_id, source_block_path, source_field, link_kind, target_entity_id, target_block_path, label)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
            )
            .map_err(wrap_sqlite_error)?;
        let entity_diagnostics = transaction
            .prepare(
                "INSERT INTO entity_diagnostics
                    (entity_id, diagnostic_index, severity, code, address, top_block_id, field_name, line, message)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
            )
            .map_err(wrap_sqlite_error)?;
        Ok(Self {
            block_fields,
            blocks,
            entities,
            entity_diagnostics,
            entity_fields,
            entity_search_fts,
            links,
        })
    }

    /// Inserts one pre-extracted [`PreparedEntityRows`] bundle into all universal tables and `FTS5`.
    pub(super) fn insert_prepared(
        &mut self,
        prepared: &PreparedEntityRows,
    ) -> Result<(), CoreError> {
        let entity_rowid = self
            .entities
            .insert(params![
                prepared.id,
                prepared.relative_path,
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
        self.entity_search_fts
            .execute(params![
                entity_rowid,
                prepared.title_plain.to_lowercase(),
                prepared.relative_path.to_lowercase(),
                prepared.directive.to_lowercase(),
                prepared.fts_body_lower
            ])
            .map_err(wrap_sqlite_error)?;
        self.insert_entity_fields(&prepared.id, &prepared.entity_fields)?;
        self.insert_blocks(&prepared.id, &prepared.blocks)?;
        self.insert_block_fields(&prepared.id, &prepared.block_fields)?;
        self.insert_links(&prepared.id, &prepared.links)?;
        self.insert_diagnostics(&prepared.id, &prepared.diagnostics)?;
        Ok(())
    }

    /// Inserts all prepared block field rows for one entity.
    fn insert_block_fields(
        &mut self,
        entity_id: &str,
        rows: &[PreparedBlockFieldRow],
    ) -> Result<(), CoreError> {
        for row in rows {
            self.block_fields
                .execute(params![
                    entity_id,
                    row.block_path,
                    row.block_directive,
                    row.field_index,
                    row.field_name,
                    row.argument_index,
                    row.token_kind,
                    row.value_raw,
                    row.value_plain,
                    row.value_num,
                    row.value_bool
                ])
                .map_err(wrap_sqlite_error)?;
        }
        Ok(())
    }

    /// Inserts all prepared flattened block rows for one entity.
    fn insert_blocks(
        &mut self,
        entity_id: &str,
        rows: &[PreparedBlockRow],
    ) -> Result<(), CoreError> {
        for row in rows {
            self.blocks
                .execute(params![
                    entity_id,
                    row.block_path,
                    row.parent_path,
                    row.block_id,
                    row.directive,
                    row.position,
                    row.modified,
                    row.plain_text
                ])
                .map_err(wrap_sqlite_error)?;
        }
        Ok(())
    }

    /// Inserts all prepared Layer 2 validation diagnostics for one entity (0 rows for conformant files).
    fn insert_diagnostics(
        &mut self,
        entity_id: &str,
        rows: &[PreparedDiagnosticRow],
    ) -> Result<(), CoreError> {
        for row in rows {
            self.entity_diagnostics
                .execute(params![
                    entity_id,
                    row.diagnostic_index,
                    row.severity,
                    row.code,
                    row.address,
                    row.top_block_id,
                    row.field_name,
                    row.line,
                    row.message
                ])
                .map_err(wrap_sqlite_error)?;
        }
        Ok(())
    }

    /// Inserts all prepared direct entity field rows for one entity.
    fn insert_entity_fields(
        &mut self,
        entity_id: &str,
        rows: &[PreparedEntityFieldRow],
    ) -> Result<(), CoreError> {
        for row in rows {
            self.entity_fields
                .execute(params![
                    entity_id,
                    row.field_index,
                    row.field_name,
                    row.argument_index,
                    row.token_kind,
                    row.value_raw,
                    row.value_plain,
                    row.value_num,
                    row.value_bool
                ])
                .map_err(wrap_sqlite_error)?;
        }
        Ok(())
    }

    /// Inserts all extracted `Inline` and `FieldRef` link rows for one entity.
    fn insert_links(&mut self, entity_id: &str, links: &[EntityLink]) -> Result<(), CoreError> {
        for link in links {
            self.links
                .execute(params![
                    entity_id,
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

/// Pre-extracted row ready for `block_fields` insertion without holding the source AST.
#[derive(Clone, Debug, PartialEq)]
pub(super) struct PreparedBlockFieldRow {
    pub(super) argument_index: i64,
    pub(super) block_directive: String,
    pub(super) block_path: String,
    pub(super) field_index: i64,
    pub(super) field_name: String,
    pub(super) token_kind: &'static str,
    pub(super) value_bool: Option<i64>,
    pub(super) value_num: SqlValue,
    pub(super) value_plain: String,
    pub(super) value_raw: String,
}

/// Pre-extracted row ready for `blocks` insertion without holding the source AST.
#[derive(Clone, Debug, Eq, PartialEq)]
pub(super) struct PreparedBlockRow {
    pub(super) block_id: String,
    pub(super) block_path: String,
    pub(super) directive: String,
    pub(super) modified: Option<String>,
    pub(super) parent_path: Option<String>,
    pub(super) plain_text: String,
    pub(super) position: i64,
}

/// Pre-extracted Layer 2 validation diagnostic row ready for `entity_diagnostics` insertion.
#[derive(Clone, Debug, Eq, PartialEq)]
pub(super) struct PreparedDiagnosticRow {
    pub(super) address: String,
    pub(super) code: &'static str,
    pub(super) diagnostic_index: i64,
    pub(super) field_name: Option<String>,
    pub(super) line: i64,
    pub(super) message: String,
    pub(super) severity: &'static str,
    pub(super) top_block_id: Option<String>,
}

/// Pre-extracted row ready for `entity_fields` insertion without holding the source AST.
#[derive(Clone, Debug, PartialEq)]
pub(super) struct PreparedEntityFieldRow {
    pub(super) argument_index: i64,
    pub(super) field_index: i64,
    pub(super) field_name: String,
    pub(super) token_kind: &'static str,
    pub(super) value_bool: Option<i64>,
    pub(super) value_num: SqlValue,
    pub(super) value_plain: String,
    pub(super) value_raw: String,
}

/// Complete pre-extracted `SQLite` row payload computed in parallel per `.nom` file.
#[derive(Clone, Debug, PartialEq)]
pub(super) struct PreparedEntityRows {
    pub(super) block_count: i64,
    pub(super) block_fields: Vec<PreparedBlockFieldRow>,
    pub(super) blocks: Vec<PreparedBlockRow>,
    pub(super) diagnostics: Vec<PreparedDiagnosticRow>,
    pub(super) directive: String,
    pub(super) entity_fields: Vec<PreparedEntityFieldRow>,
    pub(super) fts_body_lower: String,
    pub(super) has_missing_required_fields: bool,
    pub(super) has_validation_errors: bool,
    pub(super) id: String,
    pub(super) links: Vec<EntityLink>,
    pub(super) modified: String,
    pub(super) relative_path: String,
    pub(super) revision: String,
    pub(super) stat: FileStatSignature,
    pub(super) title_plain: String,
    pub(super) validation_error_count: i64,
    pub(super) validation_status: &'static str,
    pub(super) validation_warning_count: i64,
}

/// Discovers all non-hidden regular `.nom` files inside `vault_root` sorted by relative path.
pub(super) fn discover_nom_files(vault_root: &Path) -> Result<Vec<DiscoveredNomFile>, CoreError> {
    discover_nom_files_under(vault_root, vault_root)
}

/// Discovers all non-hidden regular `.nom` files under `start_directory` relative to `vault_root`.
pub(super) fn discover_nom_files_under(
    vault_root: &Path,
    start_directory: &Path,
) -> Result<Vec<DiscoveredNomFile>, CoreError> {
    let mut pending = vec![start_directory.to_path_buf()];
    let mut discovered = Vec::new();
    while let Some(directory) = pending.pop() {
        scan_dir_for_nom_files(vault_root, &directory, &mut pending, &mut discovered)?;
    }
    discovered.sort_unstable_by(|left, right| {
        left.relative_path
            .as_str()
            .cmp(right.relative_path.as_str())
    });
    Ok(discovered)
}

/// RAII guard pinning a `SQLite` WAL connection to a single consistent read-only snapshot via
/// `BEGIN` / `COMMIT` across multi-statement queries, rolling back automatically on early drop.
///
/// Supports safe nesting: if the connection is already inside a transaction, the guard becomes a
/// no-op so nested helpers share the outer snapshot.
pub(super) struct ReadSnapshotGuard<'a> {
    active: bool,
    connection: &'a Connection,
}

impl<'a> ReadSnapshotGuard<'a> {
    /// Starts a deferred read-only transaction if `connection` is currently in autocommit mode.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::IndexFailure`] when `BEGIN` fails.
    pub(super) fn begin(connection: &'a Connection) -> Result<Self, CoreError> {
        if !connection.is_autocommit() {
            return Ok(Self {
                active: false,
                connection,
            });
        }
        connection
            .execute_batch("BEGIN")
            .map_err(wrap_sqlite_error)?;
        Ok(Self {
            active: true,
            connection,
        })
    }

    /// Commits and releases the read-only snapshot transaction if owned by this guard.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::IndexFailure`] when `COMMIT` fails.
    pub(super) fn finish(mut self) -> Result<(), CoreError> {
        if self.active {
            self.active = false;
            self.connection
                .execute_batch("COMMIT")
                .map_err(wrap_sqlite_error)?;
        }
        Ok(())
    }
}

impl Drop for ReadSnapshotGuard<'_> {
    fn drop(&mut self) {
        if self.active {
            let _ = self.connection.execute_batch("ROLLBACK");
            self.active = false;
        }
    }
}

/// Registers the deterministic Unicode-aware `unicode_lower(text)` scalar function on `connection`
/// so case-insensitive `VaultQuery` `Contains` filters fold non-ASCII UTF-8 letters consistently.
///
/// # Errors
///
/// Returns [`CoreError::IndexFailure`] when registering the `SQLite` scalar function fails.
pub(super) fn register_unicode_lower_function(connection: &Connection) -> Result<(), CoreError> {
    connection
        .create_scalar_function(
            "unicode_lower",
            1,
            FunctionFlags::SQLITE_UTF8 | FunctionFlags::SQLITE_DETERMINISTIC,
            |ctx| {
                let value: Option<String> = ctx.get(0)?;
                Ok(value.map(|text| text.to_lowercase()))
            },
        )
        .map_err(wrap_sqlite_error)
}

/// Wraps a `rusqlite` error into [`CoreError::IndexFailure`].
pub(super) fn wrap_sqlite_error(error: rusqlite::Error) -> CoreError {
    CoreError::IndexFailure(Box::new(error))
}

/// Validates and records one discovered `.nom` file candidate enforcing [`MAX_VAULT_FILES`].
fn record_nom_file_candidate(
    vault_root: &Path,
    entry: &DirEntry,
    entry_path: PathBuf,
    discovered: &mut Vec<DiscoveredNomFile>,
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
        let stat = entry.metadata().map_or_else(
            |_| FileStatSignature::default(),
            |meta| FileStatSignature::from_metadata(&meta),
        );
        discovered.push(DiscoveredNomFile {
            absolute_path: entry_path,
            relative_path: validated,
            stat,
        });
    }
    Ok(())
}

/// Scans one directory for non-hidden `.nom` files and subdirectories while enforcing [`MAX_VAULT_FILES`].
fn scan_dir_for_nom_files(
    vault_root: &Path,
    directory: &Path,
    pending: &mut Vec<PathBuf>,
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
        let path = entry.path();
        if file_type.is_dir() {
            pending.push(path);
        } else if file_type.is_file() && strip_nom_extension(name_str).is_some() {
            record_nom_file_candidate(vault_root, &entry, path, discovered)?;
        }
    }
    Ok(())
}
