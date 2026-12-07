// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Universal `SQLite` v5 index schema (`FTS5` trigram search), DDL, filter/record types, ruleset
//! fingerprinting, and `.nom` directory discovery helpers.

use std::fs::{self, DirEntry, Metadata};
use std::path::{Path, PathBuf};
use std::time::UNIX_EPOCH;

use rusqlite::{params, Statement, Transaction};
use stratomicon_library::Sha256;
use stratomicon_ruleset::{
    ArgSlotRule, BlockRefBound, BlockRule, BlocksMode, CompiledRegistry, EntityRule, FieldRule,
    RulesetOrigin, SubBlockRule, TargetSelector, WildcardFieldRule,
};

use crate::error::CoreError;
use crate::nom::EntityLink;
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

/// DDL statements dropping obsolete disposable index tables during schema upgrades.
pub(super) const INDEX_RESET_SQL: &str = "
PRAGMA foreign_keys = OFF;
DROP TRIGGER IF EXISTS trg_entities_after_delete;
DROP TABLE IF EXISTS entity_search_fts;
DROP TABLE IF EXISTS index_meta;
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

/// DDL statements initializing the universal rule-blind `SQLite` cache schema (`v5`).
pub(super) const INDEX_SCHEMA_SQL: &str = "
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
    file_size_bytes INTEGER NOT NULL DEFAULT 0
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

CREATE INDEX IF NOT EXISTS idx_entities_directive ON entities(directive);
CREATE INDEX IF NOT EXISTS idx_entities_title_nocase ON entities(title_plain COLLATE NOCASE, relative_path);
CREATE INDEX IF NOT EXISTS idx_entity_fields_lookup ON entity_fields(field_name, value_plain);
CREATE INDEX IF NOT EXISTS idx_entity_fields_lookup_nocase ON entity_fields(field_name, value_plain COLLATE NOCASE);
CREATE INDEX IF NOT EXISTS idx_entity_fields_entity ON entity_fields(entity_id, field_index, arg_index);
CREATE INDEX IF NOT EXISTS idx_blocks_directive ON blocks(directive);
CREATE INDEX IF NOT EXISTS idx_block_fields_entity ON block_fields(entity_id);
CREATE INDEX IF NOT EXISTS idx_block_fields_lookup ON block_fields(block_directive, field_name, value_plain);
CREATE INDEX IF NOT EXISTS idx_block_fields_name_nocase ON block_fields(field_name, value_plain COLLATE NOCASE);
CREATE INDEX IF NOT EXISTS idx_links_source ON links(source_entity_id);
CREATE INDEX IF NOT EXISTS idx_links_target ON links(target_entity_id);
";

/// Current `PRAGMA user_version` for the disposable `SQLite` cache schema.
pub(super) const INDEX_SCHEMA_VERSION: i64 = 5;

/// Metadata key storing the active [`CompiledRegistry`] fingerprint in `index_meta`.
pub(super) const RULESET_FINGERPRINT_META_KEY: &str = "ruleset_fingerprint";

/// Domain separator prefix for deterministic ruleset fingerprint hashing.
const RULESET_FINGERPRINT_DOMAIN: &[u8] = b"stratomicon-index-ruleset-fingerprint-v1\0";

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

/// Compact filesystem change-detection signature `(mtime_ns, size_bytes)` stored per indexed entity.
#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub(crate) struct FileStatSignature {
    /// Last modification time in nanoseconds since the Unix epoch (`0` when unavailable).
    pub(crate) mtime_ns: i64,
    /// File length in bytes on disk (`0` when unavailable).
    pub(crate) size_bytes: i64,
}

impl FileStatSignature {
    /// Extracts a [`FileStatSignature`] from already-read filesystem [`Metadata`].
    #[must_use]
    pub(crate) fn from_metadata(metadata: &Metadata) -> Self {
        let mtime_ns = metadata
            .modified()
            .ok()
            .and_then(|modified| modified.duration_since(UNIX_EPOCH).ok())
            .and_then(|duration| i64::try_from(duration.as_nanos()).ok())
            .unwrap_or(0);
        let size_bytes = i64::try_from(metadata.len()).unwrap_or(i64::MAX);
        Self {
            mtime_ns,
            size_bytes,
        }
    }

    /// Reads a [`FileStatSignature`] from `path` via `symlink_metadata`, defaulting to zero on failure.
    #[must_use]
    pub(crate) fn from_path(path: &Path) -> Self {
        fs::symlink_metadata(path)
            .map_or_else(|_| Self::default(), |meta| Self::from_metadata(&meta))
    }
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
    entity_fields: Statement<'conn>,
    entity_search_fts: Statement<'conn>,
    links: Statement<'conn>,
}

impl<'conn> InsertStatements<'conn> {
    /// Prepares all six universal index `INSERT` statements once for `transaction`.
    pub(super) fn prepare(transaction: &'conn Transaction<'conn>) -> Result<Self, CoreError> {
        let entities = transaction
            .prepare(
                "INSERT INTO entities
                    (id, relative_path, directive, title_plain, modified, block_count, file_mtime_ns, file_size_bytes)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
            )
            .map_err(wrap_sqlite_error)?;
        let entity_fields = transaction
            .prepare(
                "INSERT INTO entity_fields
                    (entity_id, field_index, field_name, arg_index, token_kind, value_raw, value_plain)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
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
                prepared.stat.size_bytes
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
                    row.field_name,
                    row.argument_index,
                    row.token_kind,
                    row.value_raw,
                    row.value_plain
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
                    row.value_plain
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
#[derive(Clone, Debug, Eq, PartialEq)]
pub(super) struct PreparedBlockFieldRow {
    pub(super) argument_index: i64,
    pub(super) block_directive: String,
    pub(super) block_path: String,
    pub(super) field_name: String,
    pub(super) token_kind: &'static str,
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

/// Pre-extracted row ready for `entity_fields` insertion without holding the source AST.
#[derive(Clone, Debug, Eq, PartialEq)]
pub(super) struct PreparedEntityFieldRow {
    pub(super) argument_index: i64,
    pub(super) field_index: i64,
    pub(super) field_name: String,
    pub(super) token_kind: &'static str,
    pub(super) value_plain: String,
    pub(super) value_raw: String,
}

/// Complete pre-extracted `SQLite` row payload computed in parallel per `.nom` file.
#[derive(Clone, Debug, Eq, PartialEq)]
pub(super) struct PreparedEntityRows {
    pub(super) block_count: i64,
    pub(super) block_fields: Vec<PreparedBlockFieldRow>,
    pub(super) blocks: Vec<PreparedBlockRow>,
    pub(super) directive: String,
    pub(super) entity_fields: Vec<PreparedEntityFieldRow>,
    pub(super) fts_body_lower: String,
    pub(super) id: String,
    pub(super) links: Vec<EntityLink>,
    pub(super) modified: String,
    pub(super) relative_path: String,
    pub(super) stat: FileStatSignature,
    pub(super) title_plain: String,
}

/// Computes a deterministic SHA-256 fingerprint of active rulesets affecting `FieldRef` link indexing.
#[must_use]
pub(super) fn compute_ruleset_fingerprint(registry: &CompiledRegistry) -> String {
    let mut hasher = Sha256::new();
    hasher.update(RULESET_FINGERPRINT_DOMAIN);

    hash_usize(&mut hasher, registry.rulesets().len());
    for meta in registry.rulesets() {
        hash_str(&mut hasher, &meta.entity_id);
        hash_str(&mut hasher, &meta.namespace);
        hash_origin(&mut hasher, meta.origin);
        hash_str(&mut hasher, &meta.ruleset_spec);
        hash_str(&mut hasher, &meta.version);
    }

    hash_usize(&mut hasher, registry.entity_rules().len());
    for rule in registry.entity_rules() {
        hash_entity_rule(&mut hasher, rule);
    }

    hash_usize(&mut hasher, registry.all_block_rules().len());
    for rule in registry.all_block_rules() {
        hash_block_rule(&mut hasher, rule);
    }

    hash_usize(&mut hasher, registry.all_sub_block_rules().len());
    for rule in registry.all_sub_block_rules() {
        hash_sub_block_rule(&mut hasher, rule);
    }

    hasher.finalize_hex()
}

/// Discovers all non-hidden regular `.nom` files inside `vault_root` sorted by relative path.
pub(super) fn discover_nom_files(vault_root: &Path) -> Result<Vec<DiscoveredNomFile>, CoreError> {
    let mut pending = vec![vault_root.to_path_buf()];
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

/// Wraps a `rusqlite` error into [`CoreError::IndexFailure`].
pub(super) fn wrap_sqlite_error(error: rusqlite::Error) -> CoreError {
    CoreError::IndexFailure(Box::new(error))
}

/// Feeds an argument slot's primitive type into `hasher`.
fn hash_arg_slot(hasher: &mut Sha256, slot: &ArgSlotRule) {
    hash_str(hasher, slot.primitive_type().as_str());
}

/// Feeds explicit child block references into `hasher`.
fn hash_block_refs(hasher: &mut Sha256, refs: &[BlockRefBound]) {
    hash_usize(hasher, refs.len());
    for bound in refs {
        hash_str(hasher, &bound.directive);
    }
}

/// Feeds one compiled [`BlockRule`]'s link-relevant schema structure into `hasher`.
fn hash_block_rule(hasher: &mut Sha256, rule: &BlockRule) {
    hash_str(hasher, rule.directive());
    hash_str(hasher, rule.namespace());
    hash_target_selector(hasher, rule.applies_to());
    hash_blocks_mode(hasher, rule.sub_blocks_mode());
    hash_block_refs(hasher, rule.sub_block_refs());
    hash_field_rules(hasher, rule.fields(), rule.any_field());
}

/// Feeds a [`BlocksMode`] discriminant into `hasher`.
fn hash_blocks_mode(hasher: &mut Sha256, mode: BlocksMode) {
    let tag = match mode {
        BlocksMode::Closed => b"closed",
        BlocksMode::Open => b"open\0\0",
    };
    hasher.update(tag);
}

/// Feeds one compiled [`EntityRule`]'s link-relevant schema structure into `hasher`.
fn hash_entity_rule(hasher: &mut Sha256, rule: &EntityRule) {
    hash_str(hasher, rule.directive());
    hash_str(hasher, rule.namespace());
    hash_blocks_mode(hasher, rule.blocks_mode());
    hash_block_refs(hasher, rule.allow_blocks());
    hash_field_rules(hasher, rule.fields(), rule.any_field());
}

/// Feeds named and wildcard field argument slot primitive types into `hasher`.
fn hash_field_rules(
    hasher: &mut Sha256,
    fields: &[FieldRule],
    wildcard: Option<&WildcardFieldRule>,
) {
    hash_usize(hasher, fields.len());
    for field in fields {
        hash_str(hasher, field.name());
        hash_slot_list(hasher, field.fixed_args(), field.rest_arg());
    }
    if let Some(any) = wildcard {
        hasher.update(b"\x01");
        hash_slot_list(hasher, any.fixed_args(), any.rest_arg());
    } else {
        hasher.update(b"\x00");
    }
}

/// Feeds a [`RulesetOrigin`] tag into `hasher`.
fn hash_origin(hasher: &mut Sha256, origin: RulesetOrigin) {
    let tag = match origin {
        RulesetOrigin::Core => b"core\0\0\0\0",
        RulesetOrigin::External => b"external",
    };
    hasher.update(tag);
}

/// Feeds fixed and variadic argument slots into `hasher`.
fn hash_slot_list(hasher: &mut Sha256, fixed: &[ArgSlotRule], rest: Option<&ArgSlotRule>) {
    hash_usize(hasher, fixed.len());
    for slot in fixed {
        hash_arg_slot(hasher, slot);
    }
    if let Some(rest_slot) = rest {
        hasher.update(b"\x01");
        hash_arg_slot(hasher, rest_slot);
    } else {
        hasher.update(b"\x00");
    }
}

/// Feeds a length-prefixed UTF-8 string followed by a NUL separator into `hasher`.
fn hash_str(hasher: &mut Sha256, value: &str) {
    hash_usize(hasher, value.len());
    hasher.update(value.as_bytes());
    hasher.update(b"\0");
}

/// Feeds one compiled [`SubBlockRule`]'s link-relevant schema structure into `hasher`.
fn hash_sub_block_rule(hasher: &mut Sha256, rule: &SubBlockRule) {
    hash_str(hasher, rule.directive());
    hash_str(hasher, rule.namespace());
    hasher.update(if rule.is_plugin_private() {
        b"\x01"
    } else {
        b"\x00"
    });
    hash_target_selector(hasher, rule.parents());
    hash_blocks_mode(hasher, rule.sub_blocks_mode());
    hash_block_refs(hasher, rule.sub_block_refs());
    hash_field_rules(hasher, rule.fields(), rule.any_field());
}

/// Feeds a [`TargetSelector`] into `hasher`.
fn hash_target_selector(hasher: &mut Sha256, selector: &TargetSelector) {
    match selector {
        TargetSelector::Wildcard => hasher.update(b"*\0"),
        TargetSelector::Explicit(targets) => {
            hasher.update(b"E\0");
            hash_usize(hasher, targets.len());
            for target in targets {
                hash_str(hasher, target);
            }
        }
    }
}

/// Feeds a canonical 8-byte little-endian count into `hasher`.
fn hash_usize(hasher: &mut Sha256, value: usize) {
    let encoded = u64::try_from(value).unwrap_or(u64::MAX);
    hasher.update(&encoded.to_le_bytes());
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
        } else if file_type.is_file() && name_str.ends_with(NOM_EXTENSION) {
            record_nom_file_candidate(vault_root, &entry, path, discovered)?;
        }
    }
    Ok(())
}
