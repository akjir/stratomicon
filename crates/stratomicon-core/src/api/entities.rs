// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Entity-blind `.nom` entity, folder, and disposable `SQLite` index operations on [`CoreApi`].

use std::collections::BTreeMap;

use stratomicon_plugin::PluginPermission;

use crate::api::CoreApi;
use crate::error::CoreError;
use crate::events::{CoreEvent, VaultFileChangeKind};
use crate::logging::{LogLevel, LogSource, LogSubsystem};
use crate::nom::{
    CreateEntityRequest, EntityDetail, EntitySummary, FileNode, IndexStats, RawNomSaveResult,
    RawNomValidation,
};
use crate::runtime::RelativeFolderPath;
use crate::storage::files::{DeletedFolder, RenamedFolder};
use crate::storage::index::EntityFilter;

impl CoreApi {
    /// Creates a new `.nom` entity in the open vault and returns its resolved detail view.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when no vault is open, the request fails Layer 1 or matched Layer 2
    /// `Error` validation, or persistence fails.
    pub fn create_entity(
        &mut self,
        request: &CreateEntityRequest,
    ) -> Result<EntityDetail, CoreError> {
        let tab_width = self.config.document().editor_format_options().tab_width;
        let retention_days = self.config.document().tombstone_retention_days();
        let detail = {
            let vault = self.vault.as_mut().ok_or(CoreError::VaultNotOpen)?;
            vault.create_entity(request, &self.rulesets, tab_width, retention_days)?
        };
        let mut fields = BTreeMap::new();
        fields.insert("id".to_owned(), detail.file.entity.id.clone());
        fields.insert("path".to_owned(), detail.relative_path.clone());
        fields.insert("directive".to_owned(), detail.file.entity.directive.clone());
        let recorded = self.logger.record(
            LogLevel::Info,
            &LogSource::CoreSubsystem(LogSubsystem::Nom),
            "entity.create",
            &fields,
            None,
        );
        self.emit_log_update_if_recorded(recorded);
        self.emit_event(CoreEvent::EntityCreated {
            entity_directive: detail.file.entity.directive.clone(),
            entity_id: detail.file.entity.id.clone(),
            relative_path: detail.relative_path.clone(),
        });
        Ok(detail)
    }

    /// Creates a new folder inside the open vault and returns the refreshed relative folder list.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when no vault is open, the folder path is invalid, or creation fails.
    pub fn create_folder(&mut self, relative_path: &str) -> Result<Vec<String>, CoreError> {
        let normalized_folder = RelativeFolderPath::parse(relative_path)?;
        let folders = self
            .vault_mut()?
            .create_folder(normalized_folder.as_str())?;
        let mut fields = BTreeMap::new();
        fields.insert("path".to_owned(), normalized_folder.as_str().to_owned());
        let recorded = self.logger.record(
            LogLevel::Info,
            &LogSource::CoreSubsystem(LogSubsystem::Core),
            "folder.create",
            &fields,
            None,
        );
        self.emit_log_update_if_recorded(recorded);
        self.emit_event(CoreEvent::FolderCreated {
            relative_path: normalized_folder.as_str().to_owned(),
        });
        Ok(folders)
    }

    /// Deletes a `.nom` entity from disk and removes it from the disposable `SQLite` index.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when no vault is open, the entity is missing, or deletion fails.
    pub fn delete_entity(&mut self, entity_id: &str) -> Result<IndexStats, CoreError> {
        let relative_path = self
            .vault()?
            .find_relative_path(entity_id)?
            .ok_or(CoreError::EntityNotFound)?;
        let stats = self.vault_mut()?.delete_entity(entity_id)?;
        let mut fields = BTreeMap::new();
        fields.insert("id".to_owned(), entity_id.to_owned());
        fields.insert("entities".to_owned(), stats.entity_count.to_string());
        let recorded = self.logger.record(
            LogLevel::Info,
            &LogSource::CoreSubsystem(LogSubsystem::Nom),
            "entity.delete",
            &fields,
            None,
        );
        self.emit_log_update_if_recorded(recorded);
        self.emit_event(CoreEvent::EntityDeleted {
            entity_id: entity_id.to_owned(),
            relative_path,
        });
        Ok(stats)
    }

    /// Loads one entity together with live backlinks, outgoing links, Layer 2 validation, and stats.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when no vault is open or the entity cannot be loaded.
    pub fn get_entity(&self, entity_id: &str) -> Result<EntityDetail, CoreError> {
        self.vault()?.get_entity(entity_id, &self.rulesets)
    }

    /// Lists or searches indexed entities matching `filter`.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when no vault is open or the index query fails.
    pub fn list_entities(&self, filter: &EntityFilter) -> Result<Vec<EntitySummary>, CoreError> {
        self.vault()?.list_entities(filter)
    }

    /// Lists all non-hidden relative folder paths currently present in the open vault.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when no vault is open or folder discovery fails.
    pub fn list_folders(&self) -> Result<Vec<String>, CoreError> {
        self.vault()?.list_folders()
    }

    /// Moves or renames a `.nom` file on disk while preserving its stable Base62 entity ID.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when no vault is open, the path is unsafe, or moving fails.
    pub fn move_entity(
        &mut self,
        entity_id: &str,
        new_relative_path: &str,
    ) -> Result<EntityDetail, CoreError> {
        let old_relative_path = self
            .vault()?
            .find_relative_path(entity_id)?
            .ok_or(CoreError::EntityNotFound)?;
        let detail = {
            let vault = self.vault.as_mut().ok_or(CoreError::VaultNotOpen)?;
            vault.move_entity(entity_id, new_relative_path, &self.rulesets)?
        };
        let mut fields = BTreeMap::new();
        fields.insert("id".to_owned(), detail.file.entity.id.clone());
        fields.insert("path".to_owned(), detail.relative_path.clone());
        let recorded = self.logger.record(
            LogLevel::Info,
            &LogSource::CoreSubsystem(LogSubsystem::Nom),
            "entity.move",
            &fields,
            None,
        );
        self.emit_log_update_if_recorded(recorded);
        if old_relative_path != detail.relative_path {
            self.emit_event(CoreEvent::EntityMoved {
                entity_id: detail.file.entity.id.clone(),
                new_relative_path: detail.relative_path.clone(),
                old_relative_path,
            });
        }
        Ok(detail)
    }

    /// Deletes a folder inside the open vault (`recursive = false` requires empty), cleans up indexed
    /// descendant `.nom` entities, and emits [`CoreEvent::FolderDeleted`].
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when no vault is open, the folder is invalid, missing, non-empty (when `!recursive`), or fails.
    pub fn delete_folder(
        &mut self,
        relative_path: &str,
        recursive: bool,
    ) -> Result<DeletedFolder, CoreError> {
        let deleted = self.vault_mut()?.delete_folder(relative_path, recursive)?;
        let mut fields = BTreeMap::new();
        fields.insert("path".to_owned(), deleted.relative_path.clone());
        fields.insert("recursive".to_owned(), recursive.to_string());
        fields.insert(
            "deleted_entities".to_owned(),
            deleted.deleted_entity_count.to_string(),
        );
        let recorded = self.logger.record(
            LogLevel::Info,
            &LogSource::CoreSubsystem(LogSubsystem::Core),
            "folder.delete",
            &fields,
            None,
        );
        self.emit_log_update_if_recorded(recorded);
        self.emit_event(CoreEvent::FolderDeleted {
            relative_path: deleted.relative_path.clone(),
        });
        Ok(deleted)
    }

    /// Moves a folder inside the open vault to `new_relative_path`, updating nested `.nom` index
    /// entries while preserving stable entity identifiers and emitting [`CoreEvent::FolderRenamed`].
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when no vault is open, paths are invalid, moving into self, target collides, or I/O fails.
    pub fn move_folder(
        &mut self,
        old_relative_path: &str,
        new_relative_path: &str,
    ) -> Result<RenamedFolder, CoreError> {
        let moved = self
            .vault_mut()?
            .move_folder(old_relative_path, new_relative_path)?;
        if moved.old_relative_path != moved.new_relative_path {
            let mut fields = BTreeMap::new();
            fields.insert("old_path".to_owned(), moved.old_relative_path.clone());
            fields.insert("new_path".to_owned(), moved.new_relative_path.clone());
            fields.insert(
                "moved_entities".to_owned(),
                moved.moved_entity_count.to_string(),
            );
            let recorded = self.logger.record(
                LogLevel::Info,
                &LogSource::CoreSubsystem(LogSubsystem::Core),
                "folder.move",
                &fields,
                None,
            );
            self.emit_log_update_if_recorded(recorded);
            self.emit_event(CoreEvent::FolderRenamed {
                new_relative_path: moved.new_relative_path.clone(),
                old_relative_path: moved.old_relative_path.clone(),
            });
        }
        Ok(moved)
    }

    /// Deletes a vault folder on behalf of `plugin_id` after enforcing `file:write`.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when the plugin is missing, disabled, lacks `file:write`, or deletion fails.
    pub fn plugin_delete_folder(
        &mut self,
        plugin_id: &str,
        relative_path: &str,
        recursive: bool,
    ) -> Result<DeletedFolder, CoreError> {
        self.plugins
            .require_permission(plugin_id, PluginPermission::FileWrite)?;
        self.delete_folder(relative_path, recursive)
    }

    /// Moves a vault folder on behalf of `plugin_id` after enforcing `file:write`.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when the plugin is missing, disabled, lacks `file:write`, or moving fails.
    pub fn plugin_move_folder(
        &mut self,
        plugin_id: &str,
        old_relative_path: &str,
        new_relative_path: &str,
    ) -> Result<RenamedFolder, CoreError> {
        self.plugins
            .require_permission(plugin_id, PluginPermission::FileWrite)?;
        self.move_folder(old_relative_path, new_relative_path)
    }

    /// Renames a folder inside the open vault on behalf of `plugin_id` after enforcing `file:write`.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when the plugin is missing, disabled, lacks `file:write`, or renaming fails.
    pub fn plugin_rename_folder(
        &mut self,
        plugin_id: &str,
        old_relative_path: &str,
        new_name: &str,
    ) -> Result<RenamedFolder, CoreError> {
        self.plugins
            .require_permission(plugin_id, PluginPermission::FileWrite)?;
        self.rename_folder(old_relative_path, new_name)
    }

    /// Deletes and rebuilds the disposable `SQLite` index from canonical `.nom` files.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when no vault is open or rebuilding fails.
    pub fn rebuild_index(&mut self) -> Result<IndexStats, CoreError> {
        let stats = {
            let vault = self.vault.as_mut().ok_or(CoreError::VaultNotOpen)?;
            vault.rebuild_index(&self.rulesets)?
        };
        let mut fields = BTreeMap::new();
        fields.insert("entities".to_owned(), stats.entity_count.to_string());
        fields.insert("blocks".to_owned(), stats.block_count.to_string());
        fields.insert("links".to_owned(), stats.link_count.to_string());
        let recorded = self.logger.record(
            LogLevel::Info,
            &LogSource::CoreSubsystem(LogSubsystem::Index),
            "index.rebuild",
            &fields,
            None,
        );
        self.emit_log_update_if_recorded(recorded);
        self.emit_event(CoreEvent::IndexRebuilt {
            stats: stats.clone(),
        });
        Ok(stats)
    }

    /// Renames a folder in place inside the open vault, updating nested `.nom` index entries
    /// while preserving stable entity identifiers and emitting [`CoreEvent::FolderRenamed`].
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when no vault is open, paths or folder name are invalid, a folder or
    /// file with the target name already exists, or renaming fails.
    pub fn rename_folder(
        &mut self,
        old_relative_path: &str,
        new_name: &str,
    ) -> Result<RenamedFolder, CoreError> {
        let renamed = self
            .vault_mut()?
            .rename_folder(old_relative_path, new_name)?;
        if renamed.old_relative_path != renamed.new_relative_path {
            let mut fields = BTreeMap::new();
            fields.insert("old_path".to_owned(), renamed.old_relative_path.clone());
            fields.insert("new_path".to_owned(), renamed.new_relative_path.clone());
            fields.insert(
                "moved_entities".to_owned(),
                renamed.moved_entity_count.to_string(),
            );
            let recorded = self.logger.record(
                LogLevel::Info,
                &LogSource::CoreSubsystem(LogSubsystem::Core),
                "folder.rename",
                &fields,
                None,
            );
            self.emit_log_update_if_recorded(recorded);
            self.emit_event(CoreEvent::FolderRenamed {
                new_relative_path: renamed.new_relative_path.clone(),
                old_relative_path: renamed.old_relative_path.clone(),
            });
        }
        Ok(renamed)
    }

    /// Reconciles, validates (Layer 1 + active Layer 2 `Error` rules), serializes, and saves a
    /// structured [`FileNode`] to disk and updates `SQLite`.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when no vault is open, validation fails, or persistence fails.
    pub fn save_entity(&mut self, file: &FileNode) -> Result<EntityDetail, CoreError> {
        let tab_width = self.config.document().editor_format_options().tab_width;
        let retention_days = self.config.document().tombstone_retention_days();
        let detail = {
            let vault = self.vault.as_mut().ok_or(CoreError::VaultNotOpen)?;
            vault.save_entity(file, &self.rulesets, tab_width, retention_days)?
        };
        let mut fields = BTreeMap::new();
        fields.insert("id".to_owned(), detail.file.entity.id.clone());
        fields.insert(
            "blocks".to_owned(),
            detail.file.entity.blocks.len().to_string(),
        );
        let recorded = self.logger.record(
            LogLevel::Info,
            &LogSource::CoreSubsystem(LogSubsystem::Nom),
            "entity.save",
            &fields,
            None,
        );
        self.emit_log_update_if_recorded(recorded);
        self.emit_event(CoreEvent::EntityUpdated {
            entity_id: detail.file.entity.id.clone(),
            relative_path: detail.relative_path.clone(),
        });
        Ok(detail)
    }

    /// Parses and saves raw `.nom` text directly while preserving entity identity (Layer-1-gated,
    /// non-blocking on Layer 2).
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when no vault is open, Layer 1 syntax or ID check fails, or persistence fails.
    pub fn save_raw_nom(
        &mut self,
        entity_id: &str,
        raw_source: &str,
    ) -> Result<EntityDetail, CoreError> {
        let tab_width = self.config.document().editor_format_options().tab_width;
        let detail = {
            let vault = self.vault.as_mut().ok_or(CoreError::VaultNotOpen)?;
            vault.save_raw_nom(entity_id, raw_source, &self.rulesets, tab_width)?
        };
        let mut fields = BTreeMap::new();
        fields.insert("id".to_owned(), detail.file.entity.id.clone());
        fields.insert("bytes".to_owned(), raw_source.len().to_string());
        let recorded = self.logger.record(
            LogLevel::Info,
            &LogSource::CoreSubsystem(LogSubsystem::Nom),
            "entity.save_raw",
            &fields,
            None,
        );
        self.emit_log_update_if_recorded(recorded);
        self.emit_event(CoreEvent::EntityUpdated {
            entity_id: detail.file.entity.id.clone(),
            relative_path: detail.relative_path.clone(),
        });
        Ok(detail)
    }

    /// Saves raw `.nom` text to an existing vault `.nom` file even when Layer 1 syntax fails,
    /// returning either the valid entity detail (with non-blocking Layer 2 diagnostics) or a
    /// highlightable [`crate::NomDiagnostic`].
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when no vault is open, the path is invalid or missing, or persistence fails.
    pub fn save_raw_nom_file(
        &mut self,
        relative_path: &str,
        raw_source: &str,
    ) -> Result<RawNomSaveResult, CoreError> {
        let format_options = self.config.document().editor_format_options();
        let outcome = {
            let vault = self.vault.as_mut().ok_or(CoreError::VaultNotOpen)?;
            vault.save_raw_nom_file(relative_path, raw_source, format_options, &self.rulesets)?
        };
        match &outcome {
            RawNomSaveResult::Invalid {
                diagnostic,
                relative_path: saved_path,
                ..
            } => {
                let mut fields = BTreeMap::new();
                fields.insert("path".to_owned(), saved_path.clone());
                fields.insert("code".to_owned(), diagnostic.code.clone());
                fields.insert("line".to_owned(), diagnostic.start_line.to_string());
                fields.insert("bytes".to_owned(), raw_source.len().to_string());
                let recorded = self.logger.record(
                    LogLevel::Warn,
                    &LogSource::CoreSubsystem(LogSubsystem::Nom),
                    "entity.save_raw_invalid",
                    &fields,
                    None,
                );
                self.emit_log_update_if_recorded(recorded);
                self.emit_event(CoreEvent::VaultFileChanged {
                    change_kind: VaultFileChangeKind::Modified,
                    relative_path: saved_path.clone(),
                });
            }
            RawNomSaveResult::Valid { detail } => {
                let mut fields = BTreeMap::new();
                fields.insert("id".to_owned(), detail.file.entity.id.clone());
                fields.insert("path".to_owned(), detail.relative_path.clone());
                fields.insert("bytes".to_owned(), detail.raw_nom.len().to_string());
                fields.insert(
                    "auto_format".to_owned(),
                    format_options.auto_format.to_string(),
                );
                fields.insert("tab_width".to_owned(), format_options.tab_width.to_string());
                let recorded = self.logger.record(
                    LogLevel::Info,
                    &LogSource::CoreSubsystem(LogSubsystem::Nom),
                    "entity.save_raw",
                    &fields,
                    None,
                );
                self.emit_log_update_if_recorded(recorded);
                self.emit_event(CoreEvent::EntityUpdated {
                    entity_id: detail.file.entity.id.clone(),
                    relative_path: detail.relative_path.clone(),
                });
            }
        }
        Ok(outcome)
    }

    /// Validates raw `.nom` text against Layer 1 grammar, vault entity-ID uniqueness, active
    /// Layer 2 rulesets, and isolated `ruleset` authoring checks without disk writes.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when no vault is open, `relative_path` is invalid, or index lookup fails.
    pub fn validate_raw_nom(
        &self,
        relative_path: Option<&str>,
        raw_source: &str,
    ) -> Result<RawNomValidation, CoreError> {
        self.vault()?
            .validate_raw_nom(relative_path, raw_source, &self.rulesets)
    }
}
