// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Document, folder, and disposable `SQLite` index operations on [`CoreApi`].

use std::collections::BTreeMap;

use stratomicon_plugin::PluginPermission;

use crate::api::CoreApi;
use crate::error::CoreError;
use crate::events::{CoreEvent, VaultFileChangeKind};
use crate::files::RenamedFolder;
use crate::index::DocumentFilter;
use crate::logging::{LogLevel, LogSource, LogSubsystem};
use crate::model::{DocumentSummary, IndexStats, NomDocument};
use crate::nom_diagnostic::NomDiagnostic;
use crate::runtime::RelativeFolderPath;
use crate::vault::{CreateDocumentRequest, DocumentDetail, RawNomSaveResult};

impl CoreApi {
    /// Creates a new `.nom` document in the open vault and returns its resolved detail view.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when no vault is open, the request is invalid, or persistence fails.
    pub fn create_document(
        &mut self,
        request: &CreateDocumentRequest,
    ) -> Result<DocumentDetail, CoreError> {
        let tab_width = self.config.document().editor_format_options().tab_width;
        let detail = self.vault_mut()?.create_document(request, tab_width)?;
        let mut fields = BTreeMap::new();
        fields.insert("id".to_owned(), detail.document.id.clone());
        fields.insert("path".to_owned(), detail.relative_path.clone());
        fields.insert("kind".to_owned(), detail.document.kind.as_str().to_owned());
        let recorded = self.logger.record(
            LogLevel::Info,
            &LogSource::CoreSubsystem(LogSubsystem::Nom),
            "document.create",
            &fields,
            None,
        );
        self.emit_log_update_if_recorded(recorded);
        self.emit_event(CoreEvent::DocumentCreated {
            document_id: detail.document.id.clone(),
            kind: detail.document.kind,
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

    /// Deletes a `.nom` document from disk and removes it from the disposable `SQLite` index.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when no vault is open, the document is missing, or deletion fails.
    pub fn delete_document(&mut self, document_id: &str) -> Result<IndexStats, CoreError> {
        let relative_path = self
            .vault()?
            .find_relative_path(document_id)?
            .ok_or(CoreError::DocumentNotFound)?;
        let stats = self.vault_mut()?.delete_document(document_id)?;
        let mut fields = BTreeMap::new();
        fields.insert("id".to_owned(), document_id.to_owned());
        fields.insert("documents".to_owned(), stats.document_count.to_string());
        let recorded = self.logger.record(
            LogLevel::Info,
            &LogSource::CoreSubsystem(LogSubsystem::Nom),
            "document.delete",
            &fields,
            None,
        );
        self.emit_log_update_if_recorded(recorded);
        self.emit_event(CoreEvent::DocumentDeleted {
            document_id: document_id.to_owned(),
            relative_path,
        });
        Ok(stats)
    }

    /// Loads one document together with live backlinks, outgoing links, and evaluated query blocks.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when no vault is open or the document cannot be loaded.
    pub fn get_document(&self, document_id: &str) -> Result<DocumentDetail, CoreError> {
        self.vault()?.get_document(document_id)
    }

    /// Lists or searches indexed documents matching `filter`.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when no vault is open or the index query fails.
    pub fn list_documents(
        &self,
        filter: &DocumentFilter,
    ) -> Result<Vec<DocumentSummary>, CoreError> {
        self.vault()?.list_documents(filter)
    }

    /// Lists all non-hidden relative folder paths currently present in the open vault.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when no vault is open or folder discovery fails.
    pub fn list_folders(&self) -> Result<Vec<String>, CoreError> {
        self.vault()?.list_folders()
    }

    /// Moves or renames a `.nom` file on disk while preserving its stable document ID.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when no vault is open, the path is unsafe, or moving fails.
    pub fn move_document(
        &mut self,
        document_id: &str,
        new_relative_path: &str,
    ) -> Result<DocumentDetail, CoreError> {
        let old_relative_path = self
            .vault()?
            .find_relative_path(document_id)?
            .ok_or(CoreError::DocumentNotFound)?;
        let detail = self
            .vault_mut()?
            .move_document(document_id, new_relative_path)?;
        let mut fields = BTreeMap::new();
        fields.insert("id".to_owned(), detail.document.id.clone());
        fields.insert("path".to_owned(), detail.relative_path.clone());
        let recorded = self.logger.record(
            LogLevel::Info,
            &LogSource::CoreSubsystem(LogSubsystem::Nom),
            "document.move",
            &fields,
            None,
        );
        self.emit_log_update_if_recorded(recorded);
        if old_relative_path != detail.relative_path {
            self.emit_event(CoreEvent::DocumentMoved {
                document_id: detail.document.id.clone(),
                new_relative_path: detail.relative_path.clone(),
                old_relative_path,
            });
        }
        Ok(detail)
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
        let stats = self.vault_mut()?.rebuild_index()?;
        let mut fields = BTreeMap::new();
        fields.insert("documents".to_owned(), stats.document_count.to_string());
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
        self.emit_event(CoreEvent::IndexRebuilt { stats });
        Ok(stats)
    }

    /// Renames a folder in place inside the open vault, updating nested `.nom` index entries
    /// while preserving stable document identifiers and emitting [`CoreEvent::FolderRenamed`].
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
                "moved_documents".to_owned(),
                renamed.moved_document_count.to_string(),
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

    /// Validates, serializes, and saves a structured `.nom` document to disk and updates the index.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when no vault is open, validation fails, or persistence fails.
    pub fn save_document(&mut self, document: &NomDocument) -> Result<DocumentDetail, CoreError> {
        let tab_width = self.config.document().editor_format_options().tab_width;
        let detail = self.vault_mut()?.save_document(document, tab_width)?;
        let mut fields = BTreeMap::new();
        fields.insert("id".to_owned(), detail.document.id.clone());
        fields.insert(
            "blocks".to_owned(),
            detail.document.blocks.len().to_string(),
        );
        let recorded = self.logger.record(
            LogLevel::Info,
            &LogSource::CoreSubsystem(LogSubsystem::Nom),
            "document.save",
            &fields,
            None,
        );
        self.emit_log_update_if_recorded(recorded);
        self.emit_event(CoreEvent::DocumentUpdated {
            document_id: detail.document.id.clone(),
            relative_path: detail.relative_path.clone(),
        });
        Ok(detail)
    }

    /// Parses and saves raw `.nom` text directly while preserving document identity.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when no vault is open, syntax or ID validation fails, or persistence fails.
    pub fn save_raw_nom(
        &mut self,
        document_id: &str,
        raw_source: &str,
    ) -> Result<DocumentDetail, CoreError> {
        let tab_width = self.config.document().editor_format_options().tab_width;
        let detail = self
            .vault_mut()?
            .save_raw_nom(document_id, raw_source, tab_width)?;
        let mut fields = BTreeMap::new();
        fields.insert("id".to_owned(), detail.document.id.clone());
        fields.insert("bytes".to_owned(), raw_source.len().to_string());
        let recorded = self.logger.record(
            LogLevel::Info,
            &LogSource::CoreSubsystem(LogSubsystem::Nom),
            "document.save_raw",
            &fields,
            None,
        );
        self.emit_log_update_if_recorded(recorded);
        self.emit_event(CoreEvent::DocumentUpdated {
            document_id: detail.document.id.clone(),
            relative_path: detail.relative_path.clone(),
        });
        Ok(detail)
    }

    /// Saves raw `.nom` text to an existing vault `.nom` file even when syntax or validation fails,
    /// returning either the valid canonical document or a highlightable [`NomDiagnostic`].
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
        let outcome =
            self.vault_mut()?
                .save_raw_nom_file(relative_path, raw_source, format_options)?;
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
                    "document.save_raw_invalid",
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
                fields.insert("id".to_owned(), detail.document.id.clone());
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
                    "document.save_raw",
                    &fields,
                    None,
                );
                self.emit_log_update_if_recorded(recorded);
                self.emit_event(CoreEvent::DocumentUpdated {
                    document_id: detail.document.id.clone(),
                    relative_path: detail.relative_path.clone(),
                });
            }
        }
        Ok(outcome)
    }

    /// Validates raw `.nom` text against grammar, bounds, and vault document-ID uniqueness without disk writes.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when no vault is open, `relative_path` is invalid, or index lookup fails.
    pub fn validate_raw_nom(
        &self,
        relative_path: Option<&str>,
        raw_source: &str,
    ) -> Result<Option<NomDiagnostic>, CoreError> {
        self.vault()?.validate_raw_nom(relative_path, raw_source)
    }
}
