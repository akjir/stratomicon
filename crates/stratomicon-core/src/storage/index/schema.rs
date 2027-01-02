// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Universal `SQLite` v9 index schema (`FTS5` trigram search, typed field values, revision,
//! Layer 2 validation diagnostics), DDL, filter/record types, and `.nom` directory discovery helpers.

use std::borrow::Cow;
use std::collections::HashMap;
use std::fs::{self, DirEntry, FileType, Metadata};
use std::io::ErrorKind;
#[cfg(unix)]
use std::os::unix::fs::MetadataExt;
#[cfg(windows)]
use std::os::windows::fs::FileTypeExt;
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};

use rayon::prelude::{IntoParallelRefIterator, ParallelIterator};
use rusqlite::functions::FunctionFlags;
use rusqlite::types::Value as SqlValue;
use rusqlite::{params, Connection, Statement};
use stratomicon_library::{
    fallback_xmp_sidecar_path, is_taggable_media_path, is_valid_relative_path_segment,
    is_xmp_sidecar_path, preferred_xmp_sidecar_path, PathExclusionSet,
};

use crate::error::CoreError;
#[cfg(unix)]
use crate::fs_util::segments_eq_case_insensitive;
use crate::fs_util::{
    canonicalize_contained_regular_file_retrying, ensure_vault_state_dir_safe,
    is_symlink_or_reparse_point, retry_windows_transient_io, strip_path_prefix_with_case,
    FileStatSignature,
};
use crate::nom::{EntityLink, EntitySummary};
use crate::runtime::{strip_nom_extension, RelativeFolderPath, RelativeNomPath, RelativeVaultPath};

/// Canonical filename of the disposable `SQLite` database inside the per-vault runtime state directory.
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
pub(super) const INDEX_BATCH_SIZE: usize = 32;

/// Maximum number of `.nom` files parsed in one parallel indexing batch to bound peak heap usage.
#[cfg(not(target_os = "android"))]
pub(super) const INDEX_BATCH_SIZE: usize = 128;

/// Maximum UTF-8 bytes concatenated into one entity's `entity_search_fts.body_text` column.
pub(super) const MAX_FTS_BODY_BYTES: usize = 128 * 1024;

/// Maximum UTF-8 byte length permitted for [`EntityFilter::search_query`] (aligned with
/// `MAX_QUERY_VALUE_BYTES` and safely below `SQLite`'s `SQLITE_MAX_LIKE_PATTERN_LENGTH`).
pub(super) const MAX_SEARCH_QUERY_BYTES: usize = 1_024;

/// Disposable `SQLite` cache connection pragmas applied immediately after opening on Android.
#[cfg(target_os = "android")]
pub(super) const INDEX_CONNECTION_PRAGMAS_SQL: &str = "
PRAGMA journal_mode = WAL;
PRAGMA journal_size_limit = 1048576;
PRAGMA synchronous = NORMAL;
PRAGMA temp_store = MEMORY;
PRAGMA cache_size = -1500;
PRAGMA mmap_size = 0;
PRAGMA busy_timeout = 5000;
PRAGMA foreign_keys = ON;
";

/// Disposable `SQLite` cache connection pragmas applied immediately after opening on desktop.
#[cfg(not(target_os = "android"))]
pub(super) const INDEX_CONNECTION_PRAGMAS_SQL: &str = "
PRAGMA journal_mode = WAL;
PRAGMA journal_size_limit = 2097152;
PRAGMA synchronous = NORMAL;
PRAGMA temp_store = MEMORY;
PRAGMA cache_size = -2000;
PRAGMA busy_timeout = 5000;
PRAGMA foreign_keys = ON;
";

/// Read-only `SQLite` WAL connection pragmas applied to pooled parallel reader handles on Android.
#[cfg(target_os = "android")]
pub(super) const INDEX_READ_ONLY_PRAGMAS_SQL: &str = "
PRAGMA query_only = ON;
PRAGMA temp_store = MEMORY;
PRAGMA cache_size = -512;
PRAGMA mmap_size = 0;
PRAGMA busy_timeout = 5000;
";

/// Read-only `SQLite` WAL connection pragmas applied to pooled parallel reader handles on desktop.
#[cfg(not(target_os = "android"))]
pub(super) const INDEX_READ_ONLY_PRAGMAS_SQL: &str = "
PRAGMA query_only = ON;
PRAGMA temp_store = MEMORY;
PRAGMA cache_size = -512;
PRAGMA busy_timeout = 5000;
";

/// Ephemeral bulk-build pragmas applied exclusively to private unshared staging `SQLite` files
/// during full rebuilds before switching back to `DELETE`/`NORMAL` and `fsync`ing prior to rename.
pub(super) const INDEX_STAGING_BULK_PRAGMAS_SQL: &str = "
PRAGMA journal_mode = OFF;
PRAGMA synchronous = OFF;
PRAGMA locking_mode = EXCLUSIVE;
PRAGMA temp_store = MEMORY;
PRAGMA cache_size = -4000;
PRAGMA foreign_keys = ON;
";

/// DDL statements dropping obsolete disposable index tables during schema upgrades.
pub(super) const INDEX_RESET_SQL: &str = "
PRAGMA foreign_keys = OFF;
DROP TRIGGER IF EXISTS trg_entities_after_delete;
DROP TABLE IF EXISTS vault_file_tags;
DROP TABLE IF EXISTS vault_file_metadata;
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

/// Core table, `FTS5`, and delete-trigger DDL for the universal `SQLite` cache schema (`v7`)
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
    relative_path_lower TEXT NOT NULL,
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

CREATE TABLE IF NOT EXISTS vault_file_metadata (
    relative_path TEXT PRIMARY KEY,
    relative_path_lower TEXT NOT NULL,
    file_mtime_ns INTEGER NOT NULL DEFAULT 0,
    file_size_bytes INTEGER NOT NULL DEFAULT 0,
    sidecar_path TEXT,
    sidecar_mtime_ns INTEGER,
    sidecar_size_bytes INTEGER,
    tag_source TEXT NOT NULL DEFAULT 'none'
);

CREATE TABLE IF NOT EXISTS vault_file_tags (
    relative_path TEXT NOT NULL,
    tag_key TEXT NOT NULL,
    tag_display TEXT NOT NULL,
    PRIMARY KEY (relative_path, tag_key),
    FOREIGN KEY (relative_path) REFERENCES vault_file_metadata(relative_path) ON DELETE CASCADE
);
";

/// Delete trigger synchronizing `entity_search_fts` when rows are removed from `entities`.
pub(super) const INDEX_DELETE_TRIGGER_SQL: &str = "
CREATE TRIGGER IF NOT EXISTS trg_entities_after_delete
AFTER DELETE ON entities BEGIN
    DELETE FROM entity_search_fts WHERE rowid = OLD.rowid;
END;
";

/// DDL statements dropping all `31` secondary B-tree indexes before bulk full-vault rebuilds so
/// bulk row insertion skips per-row secondary index maintenance and builds sorted indexes once.
pub(super) const INDEX_DROP_SECONDARY_INDEXES_SQL: &str = "
DROP INDEX IF EXISTS idx_entities_relative_path_lower;
DROP INDEX IF EXISTS idx_entities_modified;
DROP INDEX IF EXISTS idx_entities_directive_modified;
DROP INDEX IF EXISTS idx_entities_validation;
DROP INDEX IF EXISTS idx_entities_title_nocase;
DROP INDEX IF EXISTS idx_entities_directive_title_nocase;
DROP INDEX IF EXISTS idx_entity_fields_lookup;
DROP INDEX IF EXISTS idx_entity_fields_lookup_nocase;
DROP INDEX IF EXISTS idx_entity_fields_num;
DROP INDEX IF EXISTS idx_entity_fields_bool;
DROP INDEX IF EXISTS idx_entity_fields_entity;
DROP INDEX IF EXISTS idx_entity_fields_entity_name;
DROP INDEX IF EXISTS idx_blocks_top_modified;
DROP INDEX IF EXISTS idx_blocks_top_directive_modified;
DROP INDEX IF EXISTS idx_blocks_top_order;
DROP INDEX IF EXISTS idx_blocks_entity_directive;
DROP INDEX IF EXISTS idx_block_fields_block;
DROP INDEX IF EXISTS idx_block_fields_lookup;
DROP INDEX IF EXISTS idx_block_fields_name_nocase;
DROP INDEX IF EXISTS idx_block_fields_num;
DROP INDEX IF EXISTS idx_block_fields_bool;
DROP INDEX IF EXISTS idx_block_fields_entity_lookup;
DROP INDEX IF EXISTS idx_links_source_target;
DROP INDEX IF EXISTS idx_links_target_source;
DROP INDEX IF EXISTS idx_links_target_block;
DROP INDEX IF EXISTS idx_links_source_block;
DROP INDEX IF EXISTS idx_entity_diagnostics_entity;
DROP INDEX IF EXISTS idx_entity_diagnostics_top_severity;
DROP INDEX IF EXISTS idx_entity_diagnostics_top_code;
DROP INDEX IF EXISTS idx_vault_file_metadata_sidecar;
DROP INDEX IF EXISTS idx_vault_file_tags_key_path;
";

/// Secondary B-tree index DDL (`31` indexes) applied immediately on normal open or after bulk row
/// insertion during off-lock staging rebuilds.
pub(super) const INDEX_SECONDARY_INDEXES_SQL: &str = "
CREATE INDEX IF NOT EXISTS idx_entities_relative_path_lower ON entities(relative_path_lower, relative_path, id);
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
CREATE INDEX IF NOT EXISTS idx_entity_fields_entity_name ON entity_fields(entity_id, field_name, field_index, arg_index, value_num, value_bool);
CREATE INDEX IF NOT EXISTS idx_blocks_top_modified ON blocks(modified DESC, entity_id ASC, position ASC, block_id ASC) WHERE parent_path IS NULL AND modified IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_blocks_top_directive_modified ON blocks(directive, modified DESC, entity_id ASC, position ASC, block_id ASC) WHERE parent_path IS NULL;
CREATE INDEX IF NOT EXISTS idx_blocks_top_order ON blocks(entity_id, position, block_id) WHERE parent_path IS NULL;
CREATE INDEX IF NOT EXISTS idx_blocks_entity_directive ON blocks(entity_id, directive);
CREATE INDEX IF NOT EXISTS idx_block_fields_block ON block_fields(entity_id, block_path, field_index, arg_index);
CREATE INDEX IF NOT EXISTS idx_block_fields_lookup ON block_fields(block_directive, field_name, value_plain, entity_id, block_path);
CREATE INDEX IF NOT EXISTS idx_block_fields_name_nocase ON block_fields(field_name, value_plain COLLATE NOCASE, entity_id, block_path);
CREATE INDEX IF NOT EXISTS idx_block_fields_num ON block_fields(field_name, value_num, entity_id, block_path) WHERE value_num IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_block_fields_bool ON block_fields(field_name, value_bool, entity_id, block_path) WHERE value_bool IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_block_fields_entity_lookup ON block_fields(entity_id, field_name, block_directive);
CREATE INDEX IF NOT EXISTS idx_links_source_target ON links(source_entity_id, target_entity_id, link_kind, source_block_path);
CREATE INDEX IF NOT EXISTS idx_links_target_source ON links(target_entity_id, source_entity_id, target_block_path);
CREATE INDEX IF NOT EXISTS idx_links_target_block ON links(target_entity_id, target_block_path, source_entity_id) WHERE target_block_path IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_links_source_block ON links(source_entity_id, source_block_path, target_entity_id) WHERE source_block_path IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_entity_diagnostics_entity ON entity_diagnostics(entity_id, top_block_id, severity, code);
CREATE INDEX IF NOT EXISTS idx_entity_diagnostics_top_severity ON entity_diagnostics(severity, entity_id, top_block_id) WHERE top_block_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_entity_diagnostics_top_code ON entity_diagnostics(code, entity_id, top_block_id) WHERE top_block_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_vault_file_metadata_sidecar ON vault_file_metadata(sidecar_path) WHERE sidecar_path IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_vault_file_tags_key_path ON vault_file_tags(tag_key, relative_path);
";

/// Current `PRAGMA user_version` for the disposable `SQLite` cache schema.
pub(super) const INDEX_SCHEMA_VERSION: i64 = 9;

/// Metadata key storing the active [`PathExclusionSet`] fingerprint in `index_meta`.
pub(super) const EXCLUSION_FINGERPRINT_META_KEY: &str = "exclusion_fingerprint";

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
    /// Optional direct Entity field name filter (optionally paired with `entity_field_prefix` or `entity_field_value`).
    pub entity_field_name: Option<String>,
    /// Optional hierarchical slash-delimited prefix filter paired with `entity_field_name`,
    /// matching exact `<prefix>` or descendant `<prefix>/...` case-insensitively.
    pub entity_field_prefix: Option<String>,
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

/// Reusable cached `INSERT` statements shared across all records inside a single transaction.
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
    /// Prepares all seven universal index `INSERT` statements from `connection`'s statement cache.
    pub(super) fn prepare(connection: &'conn Connection) -> Result<Self, CoreError> {
        let entities = connection
            .prepare(
                "INSERT INTO entities
                    (id, relative_path, relative_path_lower, directive, title_plain, modified,
                     block_count, file_mtime_ns, file_size_bytes, revision, validation_status,
                     validation_error_count, validation_warning_count,
                     has_validation_errors, has_missing_required_fields)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15)",
            )
            .map_err(wrap_sqlite_error)?;
        let entity_fields = connection
            .prepare(
                "INSERT INTO entity_fields
                    (entity_id, field_index, field_name, arg_index, token_kind,
                     value_raw, value_plain, value_num, value_bool)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
            )
            .map_err(wrap_sqlite_error)?;
        let entity_search_fts = connection
            .prepare(
                "INSERT INTO entity_search_fts
                    (rowid, title_plain, relative_path, directive, body_text)
                 VALUES (?1, ?2, ?3, ?4, ?5)",
            )
            .map_err(wrap_sqlite_error)?;
        let blocks = connection
            .prepare(
                "INSERT INTO blocks
                    (entity_id, block_path, parent_path, block_id, directive, position, modified, plain_text)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
            )
            .map_err(wrap_sqlite_error)?;
        let block_fields = connection
            .prepare(
                "INSERT INTO block_fields
                    (entity_id, block_path, block_directive, field_index, field_name, arg_index,
                     token_kind, value_raw, value_plain, value_num, value_bool)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)",
            )
            .map_err(wrap_sqlite_error)?;
        let links = connection
            .prepare(
                "INSERT INTO links
                    (source_entity_id, source_block_path, source_field, link_kind, target_entity_id, target_block_path, label)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
            )
            .map_err(wrap_sqlite_error)?;
        let entity_diagnostics = connection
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
                prepared.relative_path_lower,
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
        let directive_lower = lowercase_ascii_fast(&prepared.directive);
        let title_lower = lowercase_ascii_fast(&prepared.title_plain);
        self.entity_search_fts
            .execute(params![
                entity_rowid,
                title_lower.as_ref(),
                prepared.relative_path_lower,
                directive_lower.as_ref(),
                prepared.fts_body_lower
            ])
            .map_err(wrap_sqlite_error)?;
        self.insert_entity_fields(&prepared.id, &prepared.entity_fields)?;
        self.insert_blocks(&prepared.id, &prepared.blocks)?;
        self.insert_block_fields(&prepared.id, &prepared.blocks, &prepared.block_fields)?;
        self.insert_links(&prepared.id, &prepared.links)?;
        self.insert_diagnostics(&prepared.id, &prepared.diagnostics)?;
        Ok(())
    }

    /// Inserts all prepared block field rows for one entity, borrowing `block_path` and
    /// `block_directive` from `blocks[row.block_index]` without per-field `String` duplication.
    pub(super) fn insert_block_fields(
        &mut self,
        entity_id: &str,
        blocks: &[PreparedBlockRow],
        rows: &[PreparedBlockFieldRow],
    ) -> Result<(), CoreError> {
        for row in rows {
            let Some(block) = blocks.get(row.block_index) else {
                continue;
            };
            self.insert_single_block_field(entity_id, &block.block_path, &block.directive, row)?;
        }
        Ok(())
    }

    /// Inserts all prepared flattened block rows for one entity.
    pub(super) fn insert_blocks(
        &mut self,
        entity_id: &str,
        rows: &[PreparedBlockRow],
    ) -> Result<(), CoreError> {
        for row in rows {
            self.insert_single_block(entity_id, row)?;
        }
        Ok(())
    }

    /// Inserts all prepared Layer 2 validation diagnostics for one entity (0 rows for conformant files).
    pub(super) fn insert_diagnostics(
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
    pub(super) fn insert_entity_fields(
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
                    row.value_plain_str(),
                    row.value_num,
                    row.value_bool
                ])
                .map_err(wrap_sqlite_error)?;
        }
        Ok(())
    }

    /// Inserts all extracted `Inline` and `FieldRef` link rows for one entity.
    pub(super) fn insert_links(
        &mut self,
        entity_id: &str,
        links: &[EntityLink],
    ) -> Result<(), CoreError> {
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

    /// Inserts one flattened block row for `entity_id`.
    pub(super) fn insert_single_block(
        &mut self,
        entity_id: &str,
        row: &PreparedBlockRow,
    ) -> Result<(), CoreError> {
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
        Ok(())
    }

    /// Inserts one block field argument row for `(entity_id, block_path, block_directive)`.
    pub(super) fn insert_single_block_field(
        &mut self,
        entity_id: &str,
        block_path: &str,
        block_directive: &str,
        row: &PreparedBlockFieldRow,
    ) -> Result<(), CoreError> {
        self.block_fields
            .execute(params![
                entity_id,
                block_path,
                block_directive,
                row.field_index,
                row.field_name,
                row.argument_index,
                row.token_kind,
                row.value_raw,
                row.value_plain_str(),
                row.value_num,
                row.value_bool
            ])
            .map_err(wrap_sqlite_error)?;
        Ok(())
    }
}

/// Pre-extracted row ready for `block_fields` insertion without holding the source AST.
#[derive(Clone, Debug, PartialEq)]
pub(super) struct PreparedBlockFieldRow {
    pub(super) argument_index: i64,
    pub(super) block_index: usize,
    pub(super) field_index: i64,
    pub(super) field_name: String,
    pub(super) token_kind: &'static str,
    pub(super) value_bool: Option<i64>,
    pub(super) value_num: SqlValue,
    pub(super) value_plain: Option<String>,
    pub(super) value_raw: String,
}

impl PreparedBlockFieldRow {
    /// Returns the indexed plain-text projection, borrowing `value_raw` when identical.
    #[must_use]
    pub(super) fn value_plain_str(&self) -> &str {
        self.value_plain
            .as_deref()
            .unwrap_or(self.value_raw.as_str())
    }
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
    pub(super) value_plain: Option<String>,
    pub(super) value_raw: String,
}

impl PreparedEntityFieldRow {
    /// Returns the indexed plain-text projection, borrowing `value_raw` when identical.
    #[must_use]
    pub(super) fn value_plain_str(&self) -> &str {
        self.value_plain
            .as_deref()
            .unwrap_or(self.value_raw.as_str())
    }
}

/// Complete pre-extracted `SQLite` row payload computed in parallel per `.nom` file.
#[derive(Clone, Debug, PartialEq)]
pub(crate) struct PreparedEntityRows {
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
    pub(super) relative_path_lower: String,
    pub(super) revision: String,
    pub(super) stat: FileStatSignature,
    pub(super) title_plain: String,
    pub(super) validation_error_count: i64,
    pub(super) validation_status: &'static str,
    pub(super) validation_warning_count: i64,
}

/// Discovered regular vault media file paired with its optional active companion `.xmp` sidecar.
pub(super) struct DiscoveredImageEntry {
    pub(super) image_abs: PathBuf,
    pub(super) image_rel: String,
    pub(super) image_stat: FileStatSignature,
    pub(super) sidecar: Option<(PathBuf, String, FileStatSignature)>,
}

/// Combined single-pass vault discovery result holding both `.nom` files and taggable media entries.
pub(super) struct DiscoveredVaultEntries {
    pub(super) images: Vec<DiscoveredImageEntry>,
    pub(super) nom_files: Vec<DiscoveredNomFile>,
}

/// Discovers all non-hidden, non-excluded regular `.nom` files under `start_directory` relative to
/// `vault_root`, rejecting symlinked or escaped ancestor directories and deduplicating canonical paths.
pub(super) fn discover_nom_files_under(
    vault_root: &Path,
    start_directory: &Path,
    exclusions: &PathExclusionSet,
) -> Result<Vec<DiscoveredNomFile>, CoreError> {
    let entries = discover_vault_entries_under(vault_root, start_directory, exclusions, false)?;
    Ok(entries.nom_files)
}

/// Discovers all non-hidden, non-excluded `.nom` files, taggable media files, and companion `.xmp`
/// sidecars under `vault_root` in one shared bounded directory walk.
pub(super) fn discover_vault_entries(
    vault_root: &Path,
    exclusions: &PathExclusionSet,
) -> Result<DiscoveredVaultEntries, CoreError> {
    discover_vault_entries_under(vault_root, vault_root, exclusions, true)
}

/// Discovers `.nom` files and (when `collect_media` is `true`) taggable media + `.xmp` sidecars
/// beneath `start_directory` in one shared bounded directory walk.
pub(super) fn discover_vault_entries_under(
    vault_root: &Path,
    start_directory: &Path,
    exclusions: &PathExclusionSet,
    collect_media: bool,
) -> Result<DiscoveredVaultEntries, CoreError> {
    let canonical_root = fs::canonicalize(vault_root)?;
    let validated_start =
        verify_contained_start_directory(&canonical_root, vault_root, start_directory)?;
    if validated_start != vault_root {
        if let Ok(relative) = validated_start.strip_prefix(vault_root) {
            if let Some(relative_str) = relative.to_str() {
                if let Ok(validated_folder) = RelativeFolderPath::parse(relative_str) {
                    if exclusions.is_dir_excluded(validated_folder.as_str()) {
                        return Ok(DiscoveredVaultEntries {
                            images: Vec::new(),
                            nom_files: Vec::new(),
                        });
                    }
                }
            }
        }
    }

    let mut top_subdirs = Vec::new();
    let mut nom_files = Vec::new();
    let mut raw_images: Vec<(PathBuf, String, FileStatSignature)> = Vec::new();
    let mut sidecars: HashMap<String, (PathBuf, FileStatSignature)> = HashMap::new();
    let root_context = VaultScanContext {
        canonical_root: &canonical_root,
        collect_media,
        exclusions,
        limits: None,
        vault_root,
    };
    {
        let mut root_accumulator = VaultScanAccumulator {
            nom_files: &mut nom_files,
            raw_images: &mut raw_images,
            sidecars: &mut sidecars,
        };
        scan_dir_for_vault_entries(
            &root_context,
            &validated_start,
            &mut top_subdirs,
            &mut root_accumulator,
        )?;
    }

    if top_subdirs.len() == 1 {
        let mut accumulator = VaultScanAccumulator {
            nom_files: &mut nom_files,
            raw_images: &mut raw_images,
            sidecars: &mut sidecars,
        };
        while let Some(directory) = top_subdirs.pop() {
            scan_dir_for_vault_entries(
                &root_context,
                &directory,
                &mut top_subdirs,
                &mut accumulator,
            )?;
        }
    } else if top_subdirs.len() >= 2 {
        top_subdirs.sort_unstable();
        let limits = VaultScanLimits::new(nom_files.len(), raw_images.len(), sidecars.len());
        let parallel_context = VaultScanContext {
            canonical_root: &canonical_root,
            collect_media,
            exclusions,
            limits: Some(&limits),
            vault_root,
        };
        let results: Vec<Result<SubtreeScanOutput, CoreError>> = run_bounded_parallel(|| {
            top_subdirs
                .par_iter()
                .map(|subdir| scan_subtree_for_vault_entries(&parallel_context, subdir))
                .collect()
        });
        let mut outputs = Vec::with_capacity(results.len());
        let mut extra_nom: usize = 0;
        let mut extra_images: usize = 0;
        let mut extra_sidecars: usize = 0;
        for result in results {
            let output = result?;
            extra_nom = extra_nom.saturating_add(output.nom_files.len());
            extra_images = extra_images.saturating_add(output.raw_images.len());
            extra_sidecars = extra_sidecars.saturating_add(output.sidecars.len());
            outputs.push(output);
        }
        nom_files.reserve_exact(extra_nom);
        raw_images.reserve_exact(extra_images);
        sidecars.reserve(extra_sidecars);
        for output in outputs {
            nom_files.extend(output.nom_files);
            raw_images.extend(output.raw_images);
            sidecars.extend(output.sidecars);
        }
    }

    nom_files.sort_unstable_by(|left, right| {
        left.relative_path
            .as_str()
            .cmp(right.relative_path.as_str())
    });
    nom_files.dedup_by(|right, left| left.relative_path == right.relative_path);

    let images = if collect_media {
        pair_discovered_images_with_sidecars(raw_images, &sidecars)
    } else {
        Vec::new()
    };

    Ok(DiscoveredVaultEntries { images, nom_files })
}

/// Verifies that a per-vault runtime state directory (such as `<app_local_data_dir>/vaults/<vault_id>`
/// or `<vault_root>/.stratomicon`) and any enclosing `vaults` directory are real non-symlink,
/// non-reparse directories canonically contained inside their parent directory.
///
/// When `allow_create` is true, creates missing directories safely without following existing
/// symlinks. When `allow_create` is false, a missing directory returns `Ok(())`.
pub(super) fn ensure_safe_internal_metadata_dir(
    metadata_dir: &Path,
    allow_create: bool,
) -> Result<(), CoreError> {
    ensure_vault_state_dir_safe(
        metadata_dir,
        allow_create,
        "Vault metadata directory must be a non-symlink directory.",
    )
}

/// Resolves an existing vault-relative folder path, verifying every ancestor segment is a real
/// non-symlink directory canonically contained inside `canonical_root`, and returns the path
/// beneath `vault_root` reconstructed with true on-disk segment casing.
///
/// Returns `Ok(None)` when the folder does not exist on disk, or
/// [`CoreError::InvalidRelativeVaultPath`] when any component is symlinked, non-directory, or
/// escapes `canonical_root`.
pub(super) fn resolve_contained_vault_directory(
    canonical_root: &Path,
    vault_root: &Path,
    relative_folder: &str,
) -> Result<Option<PathBuf>, CoreError> {
    if relative_folder.is_empty() {
        return Err(CoreError::InvalidRelativeVaultPath);
    }

    let mut current = vault_root.to_path_buf();
    for segment in relative_folder.split('/') {
        if !is_valid_relative_path_segment(segment) {
            return Err(CoreError::InvalidRelativeVaultPath);
        }
        current.push(segment);
        let metadata = match fs::symlink_metadata(&current) {
            Ok(metadata) => metadata,
            Err(error) if error.kind() == ErrorKind::NotFound => return Ok(None),
            Err(error) => return Err(CoreError::Io(error)),
        };
        if is_symlink_or_reparse_point(&metadata) || !metadata.file_type().is_dir() {
            return Err(CoreError::InvalidRelativeVaultPath);
        }
    }

    let canonical_dir = fs::canonicalize(&current)?;
    if !is_strictly_contained_non_hidden_path(canonical_root, &canonical_dir)
        || !canonical_dir.is_dir()
    {
        return Err(CoreError::InvalidRelativeVaultPath);
    }
    let initial_segments =
        canonical_relative_segments(canonical_root, &canonical_dir, cfg!(windows))
            .ok_or(CoreError::InvalidRelativeVaultPath)?;
    #[cfg(unix)]
    let resolved_segments =
        resolve_unix_relative_segments_casing(vault_root, initial_segments, true)?;
    #[cfg(not(unix))]
    let resolved_segments = initial_segments;

    let mut resolved_path = vault_root.to_path_buf();
    for segment in &resolved_segments {
        resolved_path.push(segment);
    }
    Ok(Some(resolved_path))
}

/// Resolves an existing regular vault-relative `.nom` file, verifying every ancestor directory and
/// the final file entry are non-symlinked and canonically contained inside `canonical_root`, and
/// returns `(resolved_absolute_path, canonical_relative_path, leaf_metadata)` with true on-disk
/// segment casing.
///
/// Returns `Ok(None)` when any segment is missing on disk, or
/// [`CoreError::InvalidRelativeVaultPath`] on symlink, reparse point, wrong file type, or escape.
pub(super) fn resolve_contained_vault_nom_file(
    canonical_root: &Path,
    vault_root: &Path,
    relative_path: &RelativeNomPath,
) -> Result<Option<(PathBuf, RelativeNomPath, Metadata)>, CoreError> {
    let mut current = vault_root.to_path_buf();
    let mut segments = relative_path.as_str().split('/').peekable();
    let mut leaf_seen = false;

    while let Some(segment) = segments.next() {
        if !is_valid_relative_path_segment(segment) {
            return Err(CoreError::InvalidRelativeVaultPath);
        }
        current.push(segment);
        if segments.peek().is_none() {
            leaf_seen = true;
            break;
        }
        let metadata = match retry_windows_transient_io(|| fs::symlink_metadata(&current)) {
            Ok(metadata) => metadata,
            Err(error) if error.kind() == ErrorKind::NotFound => return Ok(None),
            Err(error) => return Err(CoreError::Io(error)),
        };
        if is_symlink_or_reparse_point(&metadata) || !metadata.file_type().is_dir() {
            return Err(CoreError::InvalidRelativeVaultPath);
        }
    }

    if !leaf_seen {
        return Err(CoreError::InvalidRelativeVaultPath);
    }
    let (canonical_target, metadata) =
        match canonicalize_contained_regular_file_retrying(&current, |canonical| {
            is_strictly_contained_non_hidden_path(canonical_root, canonical)
        }) {
            Ok(resolved) => resolved,
            Err(CoreError::FileNotFound) => return Ok(None),
            Err(error) => return Err(error),
        };
    let initial_segments =
        canonical_relative_segments(canonical_root, &canonical_target, cfg!(windows))
            .ok_or(CoreError::InvalidRelativeVaultPath)?;
    #[cfg(unix)]
    let resolved_segments =
        resolve_unix_relative_segments_casing(vault_root, initial_segments, false)?;
    #[cfg(not(unix))]
    let resolved_segments = initial_segments;

    let resolved_relative = RelativeNomPath::parse(&resolved_segments.join("/"))
        .map_err(|_| CoreError::InvalidRelativeVaultPath)?;
    let mut resolved_path = vault_root.to_path_buf();
    for segment in &resolved_segments {
        resolved_path.push(segment);
    }
    Ok(Some((resolved_path, resolved_relative, metadata)))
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

/// Returns a borrowed lowercase slice when `text` is already lowercase ASCII, avoiding allocation.
#[must_use]
pub(super) fn lowercase_ascii_fast(text: &str) -> Cow<'_, str> {
    if text.is_ascii() && !text.bytes().any(|byte| byte.is_ascii_uppercase()) {
        Cow::Borrowed(text)
    } else {
        Cow::Owned(text.to_lowercase())
    }
}

/// Wraps a `rusqlite` error into [`CoreError::IndexFailure`].
pub(super) fn wrap_sqlite_error(error: rusqlite::Error) -> CoreError {
    CoreError::IndexFailure(Box::new(error))
}

/// Extracts validated non-hidden relative path segments from `canonical_target` relative to
/// `canonical_root`, preserving `canonical_target`'s on-disk casing and optionally folding case
/// on Windows canonical roots.
fn canonical_relative_segments(
    canonical_root: &Path,
    canonical_target: &Path,
    ignore_case: bool,
) -> Option<Vec<String>> {
    let stripped = strip_path_prefix_with_case(canonical_target, canonical_root, ignore_case)?;
    let mut segments = Vec::new();
    for component in stripped.components() {
        let Component::Normal(part) = component else {
            return None;
        };
        let text = part.to_str()?;
        if !is_valid_relative_path_segment(text) {
            return None;
        }
        segments.push(text.to_owned());
    }
    if segments.is_empty() {
        return None;
    }
    Some(segments)
}

/// Returns true when `canonical_path` lies strictly beneath `canonical_root` with normal,
/// valid UTF-8, non-hidden components.
fn is_strictly_contained_non_hidden_path(canonical_root: &Path, canonical_path: &Path) -> bool {
    let Some(relative) = strip_path_prefix_with_case(canonical_path, canonical_root, cfg!(windows))
    else {
        return false;
    };
    let mut component_count: usize = 0;
    for component in relative.components() {
        match component {
            Component::Normal(part) => {
                let Some(text) = part.to_str() else {
                    return false;
                };
                if text.starts_with('.') {
                    return false;
                }
                component_count += 1;
            }
            _ => return false,
        }
    }
    component_count > 0
}

/// Returns true when `file_type` represents a symbolic link or Windows directory/file reparse link.
fn is_symlink_file_type(file_type: FileType) -> bool {
    #[cfg(windows)]
    {
        file_type.is_symlink() || file_type.is_symlink_dir() || file_type.is_symlink_file()
    }
    #[cfg(not(windows))]
    {
        file_type.is_symlink()
    }
}

/// Returns true when the exact OS path components of `relative` match `normalized.split('/')` 1-to-1.
fn os_relative_path_matches_normalized(relative: &Path, normalized: &str) -> bool {
    let mut normalized_segments = normalized.split('/');
    for component in relative.components() {
        let Component::Normal(part) = component else {
            return false;
        };
        let Some(segment) = part.to_str() else {
            return false;
        };
        if normalized_segments.next() != Some(segment) {
            return false;
        }
    }
    normalized_segments.next().is_none()
}

/// Validates and records one discovered `.nom` file candidate enforcing [`MAX_VAULT_FILES`].
fn record_nom_file_candidate(
    context: &VaultScanContext<'_>,
    entry: &DirEntry,
    entry_path: PathBuf,
    discovered: &mut Vec<DiscoveredNomFile>,
) -> Result<(), CoreError> {
    let Ok(relative) = entry_path.strip_prefix(context.vault_root) else {
        return Ok(());
    };
    let Some(relative_str) = relative.to_str() else {
        return Ok(());
    };
    let Ok(validated) = RelativeNomPath::parse(relative_str) else {
        return Ok(());
    };
    if !os_relative_path_matches_normalized(relative, validated.as_str()) {
        return Ok(());
    }
    if context.exclusions.is_file_excluded(validated.as_str()) {
        return Ok(());
    }
    check_vault_file_limit_before_stat(
        context.limits.map(|limits| &limits.nom_files),
        discovered.len(),
        MAX_VAULT_FILES,
    )?;
    let Ok(metadata) = entry.metadata() else {
        return Ok(());
    };
    if is_symlink_or_reparse_point(&metadata) || !metadata.file_type().is_file() {
        return Ok(());
    }
    reserve_vault_file_slot(
        context.limits.map(|limits| &limits.nom_files),
        discovered.len(),
        MAX_VAULT_FILES,
    )?;
    discovered.push(DiscoveredNomFile {
        absolute_path: entry_path,
        relative_path: validated,
        stat: FileStatSignature::from_metadata(&metadata),
    });
    Ok(())
}

/// Resolves true on-disk casing for each segment beneath `vault_root` on Unix mounts where
/// `realpath` preserves caller casing (such as Android `FUSE`/`sdcardfs`/`vfat`/`exFAT` or
/// `ext4 +F` casefold) without scanning directories on case-sensitive filesystems.
#[cfg(unix)]
fn resolve_unix_relative_segments_casing(
    vault_root: &Path,
    segments: Vec<String>,
    expect_dir_leaf: bool,
) -> Result<Vec<String>, CoreError> {
    let mut current_dir = vault_root.to_path_buf();
    let mut resolved_segments = Vec::with_capacity(segments.len());
    let last_index = segments.len().saturating_sub(1);

    for (index, segment) in segments.into_iter().enumerate() {
        let expect_dir = expect_dir_leaf || index < last_index;
        let candidate_path = current_dir.join(&segment);
        let segment_meta = fs::symlink_metadata(&candidate_path)?;
        if is_symlink_or_reparse_point(&segment_meta)
            || (expect_dir && !segment_meta.file_type().is_dir())
            || (!expect_dir && !segment_meta.file_type().is_file())
        {
            return Err(CoreError::InvalidRelativeVaultPath);
        }
        let resolved =
            resolve_unix_segment_casing(&current_dir, &segment, &segment_meta, expect_dir);
        if !is_valid_relative_path_segment(&resolved) {
            return Err(CoreError::InvalidRelativeVaultPath);
        }
        current_dir.push(&resolved);
        resolved_segments.push(resolved);
    }
    Ok(resolved_segments)
}

/// Probes whether `parent_dir` resolves a case-toggled spelling of `segment` to the exact same
/// `(dev, ino)`; only then inspects `parent_dir` with `fs::read_dir` to recover true on-disk casing.
#[cfg(unix)]
fn resolve_unix_segment_casing(
    parent_dir: &Path,
    segment: &str,
    segment_meta: &Metadata,
    expect_dir: bool,
) -> String {
    let Some(probe_name) = toggle_first_cased_char(segment) else {
        return segment.to_owned();
    };
    let Ok(probe_meta) = fs::symlink_metadata(parent_dir.join(&probe_name)) else {
        return segment.to_owned();
    };
    if is_symlink_or_reparse_point(&probe_meta)
        || probe_meta.dev() != segment_meta.dev()
        || probe_meta.ino() != segment_meta.ino()
    {
        return segment.to_owned();
    }
    resolve_unix_segment_casing_in_directory(parent_dir, segment, segment_meta, expect_dir)
}

/// Scans `parent_dir` for the true on-disk entry spelling matching `segment`, preferring an exact
/// match (protecting coexisting hard links on case-sensitive filesystems) and falling back to a
/// case-folded non-symlink entry sharing `(dev, ino)` with `segment_meta`.
#[cfg(unix)]
fn resolve_unix_segment_casing_in_directory(
    parent_dir: &Path,
    segment: &str,
    segment_meta: &Metadata,
    expect_dir: bool,
) -> String {
    let Ok(entries) = fs::read_dir(parent_dir) else {
        return segment.to_owned();
    };
    let mut case_match: Option<String> = None;
    for entry_result in entries {
        let Ok(entry) = entry_result else {
            continue;
        };
        let file_name = entry.file_name();
        let Some(entry_name) = file_name.to_str() else {
            continue;
        };
        let Ok(entry_meta) = fs::symlink_metadata(entry.path()) else {
            continue;
        };
        if is_symlink_or_reparse_point(&entry_meta)
            || (expect_dir && !entry_meta.file_type().is_dir())
            || (!expect_dir && !entry_meta.file_type().is_file())
        {
            continue;
        }
        if entry_name == segment {
            return segment.to_owned();
        }
        if case_match.is_none()
            && segments_eq_case_insensitive(entry_name, segment)
            && entry_meta.dev() == segment_meta.dev()
            && entry_meta.ino() == segment_meta.ino()
        {
            case_match = Some(entry_name.to_owned());
        }
    }
    case_match.unwrap_or_else(|| segment.to_owned())
}

/// Results collected by one parallel subtree worker during [`discover_vault_entries_under`].
struct SubtreeScanOutput {
    nom_files: Vec<DiscoveredNomFile>,
    raw_images: Vec<(PathBuf, String, FileStatSignature)>,
    sidecars: HashMap<String, (PathBuf, FileStatSignature)>,
}

/// Mutable accumulators collected during one shared single-pass vault directory walk.
struct VaultScanAccumulator<'a> {
    nom_files: &'a mut Vec<DiscoveredNomFile>,
    raw_images: &'a mut Vec<(PathBuf, String, FileStatSignature)>,
    sidecars: &'a mut HashMap<String, (PathBuf, FileStatSignature)>,
}

/// Read-only configuration shared across sequential and parallel vault discovery workers.
struct VaultScanContext<'a> {
    canonical_root: &'a Path,
    collect_media: bool,
    exclusions: &'a PathExclusionSet,
    limits: Option<&'a VaultScanLimits>,
    vault_root: &'a Path,
}

/// Shared atomic counters enforcing [`MAX_VAULT_FILES`] across parallel subtree scans.
struct VaultScanLimits {
    images: AtomicUsize,
    nom_files: AtomicUsize,
    sidecars: AtomicUsize,
}

impl VaultScanLimits {
    fn new(nom_files: usize, images: usize, sidecars: usize) -> Self {
        Self {
            images: AtomicUsize::new(images),
            nom_files: AtomicUsize::new(nom_files),
            sidecars: AtomicUsize::new(sidecars),
        }
    }
}

/// Fast non-mutating check rejecting entries once `max_files` has already been reached.
fn check_vault_file_limit_before_stat(
    counter: Option<&AtomicUsize>,
    current_local_len: usize,
    max_files: usize,
) -> Result<(), CoreError> {
    let reached = match counter {
        Some(atomic) => atomic.load(Ordering::Relaxed) >= max_files,
        None => current_local_len >= max_files,
    };
    if reached {
        return Err(CoreError::VaultFileLimitExceeded { max_files });
    }
    Ok(())
}

/// Atomically reserves one file slot below `max_files` across parallel workers (or checks local len).
fn reserve_vault_file_slot(
    counter: Option<&AtomicUsize>,
    current_local_len: usize,
    max_files: usize,
) -> Result<(), CoreError> {
    if let Some(atomic) = counter {
        if atomic.fetch_add(1, Ordering::Relaxed) >= max_files {
            return Err(CoreError::VaultFileLimitExceeded { max_files });
        }
    } else if current_local_len >= max_files {
        return Err(CoreError::VaultFileLimitExceeded { max_files });
    }
    Ok(())
}

/// Scans one top-level subdirectory subtree completely into thread-local buffers for parallel merge.
fn scan_subtree_for_vault_entries(
    context: &VaultScanContext<'_>,
    root_subdir: &Path,
) -> Result<SubtreeScanOutput, CoreError> {
    let mut pending = vec![root_subdir.to_path_buf()];
    let mut output = SubtreeScanOutput {
        nom_files: Vec::new(),
        raw_images: Vec::new(),
        sidecars: HashMap::new(),
    };
    let mut accumulator = VaultScanAccumulator {
        nom_files: &mut output.nom_files,
        raw_images: &mut output.raw_images,
        sidecars: &mut output.sidecars,
    };
    while let Some(directory) = pending.pop() {
        scan_dir_for_vault_entries(context, &directory, &mut pending, &mut accumulator)?;
    }
    Ok(output)
}

/// Associates discovered taggable media files with preferred `<image>.<ext>.xmp` or unambiguous
/// fallback `<stem>.xmp` sidecars in deterministic path order.
fn pair_discovered_images_with_sidecars(
    mut images: Vec<(PathBuf, String, FileStatSignature)>,
    sidecars: &HashMap<String, (PathBuf, FileStatSignature)>,
) -> Vec<DiscoveredImageEntry> {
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
    resolved
}

/// Scans one verified contained directory for non-hidden `.nom` files, taggable media/sidecar
/// files, and subdirectories while enforcing [`MAX_VAULT_FILES`] and TOCTOU containment checks.
fn scan_dir_for_vault_entries(
    context: &VaultScanContext<'_>,
    directory: &Path,
    pending: &mut Vec<PathBuf>,
    accumulator: &mut VaultScanAccumulator<'_>,
) -> Result<(), CoreError> {
    if directory != context.vault_root {
        let Ok(directory_metadata) = fs::symlink_metadata(directory) else {
            return Ok(());
        };
        if is_symlink_or_reparse_point(&directory_metadata)
            || !directory_metadata.file_type().is_dir()
        {
            return Ok(());
        }
        let Ok(canonical_directory) = fs::canonicalize(directory) else {
            return Ok(());
        };
        if !is_strictly_contained_non_hidden_path(context.canonical_root, &canonical_directory) {
            return Ok(());
        }
    }

    for entry_result in fs::read_dir(directory)? {
        let entry = entry_result?;
        let file_type = entry.file_type()?;
        if is_symlink_file_type(file_type) {
            continue;
        }
        let file_name = entry.file_name();
        let Some(name_str) = file_name.to_str() else {
            continue;
        };
        if !is_valid_relative_path_segment(name_str) {
            continue;
        }
        if file_type.is_dir() {
            let path = entry.path();
            if !context.exclusions.is_empty() {
                let is_excluded_dir = path
                    .strip_prefix(context.vault_root)
                    .ok()
                    .and_then(Path::to_str)
                    .and_then(|raw| RelativeFolderPath::parse(raw).ok())
                    .is_some_and(|folder| context.exclusions.is_dir_excluded(folder.as_str()));
                if is_excluded_dir {
                    continue;
                }
            }
            pending.push(path);
        } else if file_type.is_file() {
            if strip_nom_extension(name_str).is_some() {
                record_nom_file_candidate(context, &entry, entry.path(), accumulator.nom_files)?;
            } else if context.collect_media
                && (is_taggable_media_path(name_str) || is_xmp_sidecar_path(name_str))
            {
                record_media_or_sidecar_candidate(
                    context,
                    &entry,
                    entry.path(),
                    accumulator.raw_images,
                    accumulator.sidecars,
                )?;
            }
        }
    }
    Ok(())
}

/// Records one regular non-symlink taggable media or `.xmp` sidecar entry during a shared walk,
/// validating paths via [`RelativeVaultPath`] + [`os_relative_path_matches_normalized`] and
/// enforcing [`MAX_VAULT_FILES`] on both media files and `.xmp` sidecars.
fn record_media_or_sidecar_candidate(
    context: &VaultScanContext<'_>,
    entry: &DirEntry,
    path: PathBuf,
    raw_images: &mut Vec<(PathBuf, String, FileStatSignature)>,
    sidecars: &mut HashMap<String, (PathBuf, FileStatSignature)>,
) -> Result<(), CoreError> {
    let Ok(relative) = path.strip_prefix(context.vault_root) else {
        return Ok(());
    };
    let Some(relative_str) = relative.to_str() else {
        return Ok(());
    };
    let Ok(validated) = RelativeVaultPath::parse(relative_str) else {
        return Ok(());
    };
    let normalized = validated.as_str();
    if !os_relative_path_matches_normalized(relative, normalized) {
        return Ok(());
    }
    if is_taggable_media_path(normalized) {
        if context.exclusions.is_file_excluded(normalized) {
            return Ok(());
        }
        check_vault_file_limit_before_stat(
            context.limits.map(|limits| &limits.images),
            raw_images.len(),
            MAX_VAULT_FILES,
        )?;
        if let Ok(metadata) = entry.metadata() {
            if !is_symlink_or_reparse_point(&metadata) && metadata.file_type().is_file() {
                reserve_vault_file_slot(
                    context.limits.map(|limits| &limits.images),
                    raw_images.len(),
                    MAX_VAULT_FILES,
                )?;
                raw_images.push((
                    path,
                    normalized.to_owned(),
                    FileStatSignature::from_metadata(&metadata),
                ));
            }
        }
    } else if is_xmp_sidecar_path(normalized) && !context.exclusions.is_file_excluded(normalized) {
        if !sidecars.contains_key(normalized) {
            check_vault_file_limit_before_stat(
                context.limits.map(|limits| &limits.sidecars),
                sidecars.len(),
                MAX_VAULT_FILES,
            )?;
        }
        if let Ok(metadata) = entry.metadata() {
            if !is_symlink_or_reparse_point(&metadata) && metadata.file_type().is_file() {
                if !sidecars.contains_key(normalized) {
                    reserve_vault_file_slot(
                        context.limits.map(|limits| &limits.sidecars),
                        sidecars.len(),
                        MAX_VAULT_FILES,
                    )?;
                }
                sidecars.insert(
                    normalized.to_owned(),
                    (path, FileStatSignature::from_metadata(&metadata)),
                );
            }
        }
    }
    Ok(())
}

/// Inner testable implementation of [`record_media_or_sidecar_candidate`] with explicit `max_files`.
#[cfg(test)]
fn record_media_or_sidecar_candidate_with_limit(
    vault_root: &Path,
    exclusions: &PathExclusionSet,
    entry: &DirEntry,
    path: PathBuf,
    raw_images: &mut Vec<(PathBuf, String, FileStatSignature)>,
    sidecars: &mut HashMap<String, (PathBuf, FileStatSignature)>,
    max_files: usize,
) -> Result<(), CoreError> {
    let Ok(relative) = path.strip_prefix(vault_root) else {
        return Ok(());
    };
    let Some(relative_str) = relative.to_str() else {
        return Ok(());
    };
    let Ok(validated) = RelativeVaultPath::parse(relative_str) else {
        return Ok(());
    };
    let normalized = validated.as_str();
    if !os_relative_path_matches_normalized(relative, normalized) {
        return Ok(());
    }
    if is_taggable_media_path(normalized) {
        if exclusions.is_file_excluded(normalized) {
            return Ok(());
        }
        if raw_images.len() >= max_files {
            return Err(CoreError::VaultFileLimitExceeded { max_files });
        }
        if let Ok(metadata) = entry.metadata() {
            if !is_symlink_or_reparse_point(&metadata) && metadata.file_type().is_file() {
                raw_images.push((
                    path,
                    normalized.to_owned(),
                    FileStatSignature::from_metadata(&metadata),
                ));
            }
        }
    } else if is_xmp_sidecar_path(normalized) && !exclusions.is_file_excluded(normalized) {
        if sidecars.len() >= max_files && !sidecars.contains_key(normalized) {
            return Err(CoreError::VaultFileLimitExceeded { max_files });
        }
        if let Ok(metadata) = entry.metadata() {
            if !is_symlink_or_reparse_point(&metadata) && metadata.file_type().is_file() {
                sidecars.insert(
                    normalized.to_owned(),
                    (path, FileStatSignature::from_metadata(&metadata)),
                );
            }
        }
    }
    Ok(())
}

/// Flips the case of the first cased Unicode scalar in `segment` to produce a single sibling probe,
/// returning `None` when `segment` contains no cased characters.
#[cfg(any(test, unix))]
fn toggle_first_cased_char(segment: &str) -> Option<String> {
    for (byte_index, character) in segment.char_indices() {
        let toggled = if character.is_lowercase() {
            character.to_uppercase().to_string()
        } else if character.is_uppercase() {
            character.to_lowercase().to_string()
        } else {
            continue;
        };
        let char_end = byte_index + character.len_utf8();
        if toggled != segment[byte_index..char_end] {
            let mut candidate = String::with_capacity(segment.len() + toggled.len());
            candidate.push_str(&segment[..byte_index]);
            candidate.push_str(&toggled);
            candidate.push_str(&segment[char_end..]);
            return Some(candidate);
        }
    }
    None
}

/// Validates that `start_directory` is either `vault_root` or a non-symlinked subdirectory whose
/// every intermediate component passes segment validation and canonical containment inside `canonical_root`.
fn verify_contained_start_directory(
    canonical_root: &Path,
    vault_root: &Path,
    start_directory: &Path,
) -> Result<PathBuf, CoreError> {
    let relative_start = start_directory
        .strip_prefix(vault_root)
        .map_err(|_| CoreError::InvalidRelativeVaultPath)?;
    let mut current = vault_root.to_path_buf();
    let mut has_relative_segments = false;

    for component in relative_start.components() {
        match component {
            Component::CurDir => {}
            Component::Normal(part) => {
                let Some(segment) = part.to_str() else {
                    return Err(CoreError::InvalidRelativeVaultPath);
                };
                if !is_valid_relative_path_segment(segment) {
                    return Err(CoreError::InvalidRelativeVaultPath);
                }
                current.push(part);
                let metadata = fs::symlink_metadata(&current)?;
                if is_symlink_or_reparse_point(&metadata) || !metadata.file_type().is_dir() {
                    return Err(CoreError::InvalidRelativeVaultPath);
                }
                has_relative_segments = true;
            }
            _ => return Err(CoreError::InvalidRelativeVaultPath),
        }
    }

    if has_relative_segments {
        let canonical_start = fs::canonicalize(&current)?;
        if !is_strictly_contained_non_hidden_path(canonical_root, &canonical_start)
            || !canonical_start.is_dir()
        {
            return Err(CoreError::InvalidRelativeVaultPath);
        }
    } else if !canonical_root.is_dir() {
        return Err(CoreError::InvalidRelativeVaultPath);
    }

    Ok(current)
}

/// Executes `work` on a bounded `rayon` pool (4 threads on Android, global pool on desktop).
pub(super) fn run_bounded_parallel<R: Send>(work: impl FnOnce() -> R + Send) -> R {
    crate::fs_util::run_bounded_parallel(work)
}

#[cfg(test)]
mod tests {
    use std::process;
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::time::{SystemTime, UNIX_EPOCH};

    use super::*;

    static SCHEMA_TEST_SEQUENCE: AtomicU64 = AtomicU64::new(0);

    fn unique_temp_dir(tag: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_or(0, |duration| duration.as_nanos());
        let sequence = SCHEMA_TEST_SEQUENCE.fetch_add(1, Ordering::Relaxed);
        let directory = std::env::temp_dir().join(format!(
            "stratomicon-schema-{tag}-{}-{nanos}-{sequence}",
            process::id()
        ));
        fs::create_dir_all(&directory).expect("create temp dir");
        directory
    }

    #[test]
    fn discover_nom_files_skips_invalid_segments_and_aliases() {
        let vault_root = unique_temp_dir("discover-alias");
        let valid_content = "NOM 1.0.0\n\nrecord 4aLpHa0001 2026-12-23T09:00:00Z {\n}\n";
        let alias_content = "NOM 1.0.0\n\nrecord 5bEtA00002 2026-12-23T09:00:00Z {\n}\n";
        fs::write(vault_root.join("alpha.nom"), valid_content).expect("write alpha.nom");
        fs::write(vault_root.join(" alpha.nom"), alias_content).expect("write leading space file");
        #[cfg(unix)]
        {
            fs::create_dir_all(vault_root.join(" spaced ")).expect("create spaced dir");
            fs::write(vault_root.join(" spaced ").join("ghost.nom"), alias_content)
                .expect("write nested spaced file");
            fs::write(vault_root.join("notes\\alpha.nom"), alias_content)
                .expect("write posix backslash file");
        }

        let empty = PathExclusionSet::empty();
        let discovered =
            discover_nom_files_under(&vault_root, &vault_root, &empty).expect("discover nom files");
        let paths: Vec<&str> = discovered
            .iter()
            .map(|item| item.relative_path.as_str())
            .collect();
        assert_eq!(
            paths,
            vec!["alpha.nom"],
            "discover_nom_files must ignore invalid segments and aliased paths"
        );

        let _ = fs::remove_dir_all(&vault_root);
    }

    #[cfg(unix)]
    #[test]
    fn discover_nom_files_under_rejects_intermediate_symlink_escape() {
        use std::os::unix::fs::symlink;

        let base = unique_temp_dir("symlink-escape");
        let vault_root = base.join("vault");
        let outside_sub = base.join("outside").join("sub");
        fs::create_dir_all(&vault_root).expect("create vault");
        fs::create_dir_all(&outside_sub).expect("create outside sub");
        fs::write(
            outside_sub.join("secret.nom"),
            "NOM 1.0.0\n\nrecord 9sEcReT001 2026-12-23T09:00:00Z {\n    note n1 2026-12-23T09:00:00Z {\n        body \"outside secret\"\n    }\n}\n",
        )
        .expect("write outside secret");
        symlink(base.join("outside"), vault_root.join("notes")).expect("create notes symlink");

        let empty = PathExclusionSet::empty();
        let discovered =
            discover_nom_files_under(&vault_root, &vault_root.join("notes/sub"), &empty);
        assert!(
            discovered.is_err() || discovered.as_ref().is_ok_and(Vec::is_empty),
            "discover_nom_files_under must never traverse or return files across a symlinked ancestor"
        );

        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn canonical_relative_segments_folds_windows_unicode_roots_and_preserves_target_casing() {
        assert_eq!(
            canonical_relative_segments(
                Path::new(r"\\?\C:\Vaults\büro"),
                Path::new(r"\\?\C:\Vaults\BÜRO\Notes\Alpha.nom"),
                true,
            ),
            Some(vec!["Notes".to_owned(), "Alpha.nom".to_owned()])
        );
        assert_eq!(
            canonical_relative_segments(
                Path::new(r"\\?\C:\Vaults\Büro"),
                Path::new(r"\\?\C:\Vaults\Büro\.stratomicon\Alpha.nom"),
                true,
            ),
            None,
            "hidden .stratomicon segments must be rejected"
        );
        assert_eq!(
            toggle_first_cased_char("alpha.nom"),
            Some("Alpha.nom".to_owned())
        );
        assert_eq!(
            toggle_first_cased_char("Alpha.nom"),
            Some("alpha.nom".to_owned())
        );
        assert_eq!(
            toggle_first_cased_char("2026_notes"),
            Some("2026_Notes".to_owned())
        );
        assert_eq!(toggle_first_cased_char("büro"), Some("Büro".to_owned()));
        assert_eq!(toggle_first_cased_char("2026-12"), None);
    }

    #[cfg(unix)]
    #[test]
    fn resolve_unix_segment_casing_in_directory_recovers_disk_case_and_preserves_hard_links() {
        let vault_root = unique_temp_dir("unix-segment-casing");
        let alpha_path = vault_root.join("Alpha.nom");
        let notes_dir = vault_root.join("Notes");
        fs::write(&alpha_path, "NOM 1.0.0\n").expect("write Alpha.nom");
        fs::create_dir_all(&notes_dir).expect("create Notes dir");

        let alpha_meta = fs::symlink_metadata(&alpha_path).expect("stat Alpha.nom");
        let notes_meta = fs::symlink_metadata(&notes_dir).expect("stat Notes");

        assert_eq!(
            resolve_unix_segment_casing_in_directory(&vault_root, "alpha.nom", &alpha_meta, false),
            "Alpha.nom",
            "case-insensitive resolution must recover on-disk file casing"
        );
        assert_eq!(
            resolve_unix_segment_casing_in_directory(&vault_root, "notes", &notes_meta, true),
            "Notes",
            "case-insensitive resolution must recover on-disk folder casing"
        );

        // When both hard links coexist on case-sensitive Unix, exact match must always win.
        let lower_alpha = vault_root.join("alpha.nom");
        fs::hard_link(&alpha_path, &lower_alpha).expect("hard link alpha.nom");
        let lower_meta = fs::symlink_metadata(&lower_alpha).expect("stat lower alpha.nom");
        assert_eq!(
            resolve_unix_segment_casing_in_directory(&vault_root, "alpha.nom", &lower_meta, false),
            "alpha.nom",
            "exact match must win when case-differing hard links coexist"
        );
        assert_eq!(
            resolve_unix_segment_casing_in_directory(&vault_root, "Alpha.nom", &alpha_meta, false),
            "Alpha.nom",
            "exact uppercase match must remain stable when hard links coexist"
        );

        // Symlinked vault_root must still return paths prefixed by vault_root for discover_nom_files_under.
        {
            use std::os::unix::fs::symlink;

            let wrapper = unique_temp_dir("symlinked-vault-root");
            let linked_vault = wrapper.join("vault-link");
            symlink(&vault_root, &linked_vault).expect("symlink vault root");
            let canonical_root = fs::canonicalize(&linked_vault).expect("canonical linked root");

            let resolved_dir =
                resolve_contained_vault_directory(&canonical_root, &linked_vault, "Notes")
                    .expect("resolve dir under symlinked vault root")
                    .expect("Notes dir exists");
            assert_eq!(resolved_dir, linked_vault.join("Notes"));

            let alpha_rel = RelativeNomPath::parse("Alpha.nom").expect("Alpha.nom");
            let (resolved_file, resolved_rel, _) =
                resolve_contained_vault_nom_file(&canonical_root, &linked_vault, &alpha_rel)
                    .expect("resolve nom under symlinked vault root")
                    .expect("Alpha.nom exists");
            assert_eq!(resolved_file, linked_vault.join("Alpha.nom"));
            assert_eq!(resolved_rel.as_str(), "Alpha.nom");

            let _ = fs::remove_dir_all(&wrapper);
        }

        let _ = fs::remove_dir_all(&vault_root);
    }

    #[test]
    fn discover_media_and_sidecars_rejects_invalid_or_aliased_paths_and_enforces_sidecar_cap() {
        let vault_root = unique_temp_dir("discover-media-validation");
        fs::write(vault_root.join("photo.jpg"), b"fake-jpeg").expect("write photo.jpg");
        fs::write(vault_root.join("photo.jpg.xmp"), b"<x:xmpmeta/>").expect("write photo.jpg.xmp");
        fs::write(vault_root.join(" spaced.jpg"), b"bad-space").expect("write spaced media");
        fs::write(vault_root.join(" spaced.jpg.xmp"), b"<x:xmpmeta/>")
            .expect("write spaced sidecar");
        #[cfg(unix)]
        {
            fs::write(vault_root.join("sub\\alias.jpg"), b"backslash-media")
                .expect("write backslash media");
            fs::write(vault_root.join("sub\\alias.jpg.xmp"), b"<x:xmpmeta/>")
                .expect("write backslash sidecar");
            fs::create_dir_all(vault_root.join(" padded ")).expect("create padded dir");
            fs::write(vault_root.join(" padded ").join("img.png"), b"padded-media")
                .expect("write nested padded media");
        }

        let empty = PathExclusionSet::empty();
        let discovered = discover_vault_entries_under(&vault_root, &vault_root, &empty, true)
            .expect("discover vault entries");
        let media_paths: Vec<&str> = discovered
            .images
            .iter()
            .map(|item| item.image_rel.as_str())
            .collect();
        assert_eq!(
            media_paths,
            vec!["photo.jpg"],
            "media discovery must skip invalid segments and aliased paths"
        );
        assert_eq!(
            discovered.images[0]
                .sidecar
                .as_ref()
                .map(|(_, rel, _)| rel.as_str()),
            Some("photo.jpg.xmp"),
            "valid companion sidecar must remain paired"
        );

        // Sidecar cap enforcement via record_media_or_sidecar_candidate_with_limit.
        fs::write(vault_root.join("extra.jpg.xmp"), b"<x:xmpmeta/>").expect("write extra sidecar");
        let mut raw_images = Vec::new();
        let mut sidecars = HashMap::new();
        sidecars.insert(
            "existing.jpg.xmp".to_owned(),
            (
                vault_root.join("existing.jpg.xmp"),
                FileStatSignature::default(),
            ),
        );
        let extra_entry = fs::read_dir(&vault_root)
            .expect("read dir")
            .filter_map(Result::ok)
            .find(|entry| entry.file_name().to_str() == Some("extra.jpg.xmp"))
            .expect("locate extra.jpg.xmp DirEntry");
        let cap_result = record_media_or_sidecar_candidate_with_limit(
            &vault_root,
            &empty,
            &extra_entry,
            extra_entry.path(),
            &mut raw_images,
            &mut sidecars,
            1,
        );
        assert!(
            matches!(
                cap_result,
                Err(CoreError::VaultFileLimitExceeded { max_files: 1 })
            ),
            "sidecar map at cap must return VaultFileLimitExceeded, got {cap_result:?}"
        );

        let _ = fs::remove_dir_all(&vault_root);
    }
}
