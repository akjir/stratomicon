// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Universal, entity-blind disposable `SQLite` index layer (`INDEX_SCHEMA_VERSION = 3`)
//! with `rayon` parallel Layer 1 `NOM Base 1.0.0` scanning.

mod query;
mod schema;

use std::collections::HashSet;
use std::fs;
use std::path::{Path, PathBuf};

use rayon::prelude::{IntoParallelRefIterator, ParallelIterator};
use rusqlite::{params, params_from_iter, Connection, OptionalExtension};
use stratomicon_library::nom_base::FileNode;
use stratomicon_library::rewrite_relative_path_prefix;
use stratomicon_ruleset::CompiledRegistry;

use self::query::{
    attach_fields_to_summaries, build_list_entities_query, collect_rows, escape_like_pattern,
    map_backlink_row, map_entity_summary_row, map_outgoing_link_row, query_count,
    query_directive_counts,
};
use self::schema::{
    discover_nom_files, parse_nom_file_for_index, wrap_sqlite_error, IndexedFileRecord,
    InsertStatements, INDEX_RESET_SQL, INDEX_SCHEMA_SQL, INDEX_SCHEMA_VERSION,
};
use crate::error::CoreError;
use crate::nom::{BacklinkEntry, EntitySummary, IndexStats, OutgoingLinkEntry};
use crate::runtime::RelativeNomPath;

pub use self::schema::{
    EntityFilter, INDEX_FILE_NAME, MAX_INDEXED_BLOCK_FIELDS_PER_FILE, MAX_INDEXED_ENTITY_FIELDS,
    MAX_INDEXED_LINKS_PER_FILE, MAX_INDEXED_VALUE_BYTES, MAX_SEARCH_RESULTS, MAX_VAULT_FILES,
};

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

#[cfg(test)]
mod tests {
    use std::time::{SystemTime, UNIX_EPOCH};

    use stratomicon_library::nom_base::parse_nom_base_str;
    use stratomicon_ruleset::{compile, RulesetInput, RulesetOrigin};

    use crate::nom::LinkKind;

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
