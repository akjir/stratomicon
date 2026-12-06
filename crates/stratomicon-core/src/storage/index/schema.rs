// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Universal `SQLite` v3 index schema, DDL, filter/record types, and `.nom` ingestion helpers.

use std::fs;
use std::path::{Path, PathBuf};

use rusqlite::{params, Statement, Transaction};
use stratomicon_library::nom_base::model::MAX_FILE_BYTES;
use stratomicon_library::nom_base::{
    parse_nom_base_str, ArgumentToken, BlockMember, BlockNode, FieldNode, FileNode,
};
use stratomicon_library::truncate_utf8;
use stratomicon_ruleset::CompiledRegistry;

use crate::error::CoreError;
use crate::nom::{extract_block_plain_text, extract_file_links, to_plain_text};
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
pub(super) const INDEX_RESET_SQL: &str = "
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
pub(super) const INDEX_SCHEMA_SQL: &str = "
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
pub(super) const INDEX_SCHEMA_VERSION: i64 = 3;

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

/// Flattened block metadata item ready for bounded `SQLite` insertion.
pub(super) struct FlattenedBlock<'a> {
    block: &'a BlockNode,
    block_path: String,
    parent_path: Option<String>,
    position: usize,
}

/// Reusable prepared `INSERT` statements shared across all records inside a single transaction.
pub(super) struct InsertStatements<'conn> {
    block_fields: Statement<'conn>,
    blocks: Statement<'conn>,
    entities: Statement<'conn>,
    entity_fields: Statement<'conn>,
    links: Statement<'conn>,
}

impl<'conn> InsertStatements<'conn> {
    /// Prepares all five universal index `INSERT` statements once for `transaction`.
    pub(super) fn prepare(transaction: &'conn Transaction<'conn>) -> Result<Self, CoreError> {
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
    pub(super) fn insert_entity(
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

/// Discovers all non-hidden regular `.nom` files inside `vault_root` sorted by relative path.
pub(super) fn discover_nom_files(
    vault_root: &Path,
) -> Result<Vec<(RelativeNomPath, PathBuf)>, CoreError> {
    let mut pending = vec![vault_root.to_path_buf()];
    let mut discovered = Vec::new();
    while let Some(directory) = pending.pop() {
        scan_dir_for_nom_files(vault_root, &directory, &mut pending, &mut discovered)?;
    }
    discovered.sort_by(|left, right| left.0.as_str().cmp(right.0.as_str()));
    Ok(discovered)
}

/// Flattens Top-Level Blocks and Nested Sub-Blocks iteratively into declaration order.
pub(super) fn flatten_entity_blocks(top_blocks: &[BlockNode]) -> Vec<FlattenedBlock<'_>> {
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

/// Reads and Layer-1-parses one `.nom` file for parallel vault indexing, skipping corrupt/oversized files.
pub(super) fn parse_nom_file_for_index(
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

/// Wraps a `rusqlite` error into [`CoreError::IndexFailure`].
pub(super) fn wrap_sqlite_error(error: rusqlite::Error) -> CoreError {
    CoreError::IndexFailure(Box::new(error))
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
