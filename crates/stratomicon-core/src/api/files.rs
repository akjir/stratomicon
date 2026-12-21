// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Vault file CRUD, copy/move/delete, raw-text persistence, sync rules lookup, and off-lock
//! vault file handles on [`CoreApi`].

use std::path::{Path, PathBuf};

use stratomicon_library::{encode_base64, mime_type_for_path};
use stratomicon_plugin::{FileDispatchResult, PluginPermission, ResolvedSyncRules};
use stratomicon_ruleset::CompiledRegistry;

use crate::api::file_handlers::FILE_HANDLER_EXTERNAL;
use crate::api::CoreApi;
use crate::error::CoreError;
use crate::events::{CoreEvent, VaultFileChangeKind};
use crate::fs_util::{read_regular_file_range, stat_regular_file_etag};
use crate::logging::{LogLevel, LogSource, LogSubsystem};
use crate::nom::IndexStats;
use crate::runtime::{RelativeNomPath, RelativeVaultPath};
use crate::storage::files::{
    self, MovedVaultFile, OpenedVaultFile, RawTextFileDetail, VaultBinaryFile, VaultFileEntry,
    MAX_VAULT_BINARY_BYTES,
};
use crate::storage::vault::VaultService;

/// Self-contained validated handle to an existing regular vault file for off-lock reads.
#[derive(Clone, Debug)]
pub struct ResolvedVaultFileHandle {
    canonical_path: PathBuf,
    content_type: &'static str,
    file_name: String,
    relative_path: String,
}

impl ResolvedVaultFileHandle {
    /// Returns the validated canonical on-disk path of the vault file.
    #[must_use]
    pub fn canonical_path(&self) -> &Path {
        self.canonical_path.as_path()
    }

    /// Returns the inferred static MIME content type for this vault file.
    #[must_use]
    pub const fn content_type(&self) -> &'static str {
        self.content_type
    }

    /// Returns the base file name segment for this vault file.
    #[must_use]
    pub fn file_name(&self) -> &str {
        self.file_name.as_str()
    }

    /// Reads the bounded file bytes and encodes them as Base64 off-lock.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when the file is missing, symlinked, exceeds bounds, or fails I/O.
    pub fn read_base64(&self) -> Result<VaultBinaryFile, CoreError> {
        let bytes = self.read_bounded_bytes()?;
        let size_bytes = u64::try_from(bytes.len()).unwrap_or(u64::MAX);
        Ok(VaultBinaryFile {
            bytes_base64: encode_base64(&bytes),
            file_name: self.file_name.clone(),
            mime_type: self.content_type.to_owned(),
            relative_path: self.relative_path.clone(),
            size_bytes,
        })
    }

    /// Reads the bounded raw file bytes off-lock enforcing [`MAX_VAULT_BINARY_BYTES`].
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when the file is missing, symlinked, exceeds bounds, or fails I/O.
    pub fn read_bounded_bytes(&self) -> Result<Vec<u8>, CoreError> {
        files::read_bounded_bytes(&self.canonical_path, MAX_VAULT_BINARY_BYTES)
    }

    /// Reads at most `length` bytes starting at `start` from this regular vault file off-lock.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when the file is missing, symlinked, or seeking/reading fails.
    pub fn read_range(&self, start: u64, length: usize) -> Result<Vec<u8>, CoreError> {
        read_regular_file_range(&self.canonical_path, start, length)
    }

    /// Returns the normalized vault-relative path of this file.
    #[must_use]
    pub fn relative_path(&self) -> &str {
        self.relative_path.as_str()
    }

    /// Computes a lightweight weak HTTP `ETag` validator and total byte size from a single `lstat`
    /// without reading or hashing the file body.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when the file is missing, symlinked, or unreadable.
    pub fn stat_etag(&self) -> Result<(String, u64), CoreError> {
        stat_regular_file_etag(&self.canonical_path)
    }
}

impl CoreApi {
    /// Copies a `.nom` or non-`.nom` vault file to a new path inside the open vault without
    /// overwriting existing targets. Layer-1-valid `.nom` copies receive a fresh Base62 entity ID.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when no vault is open, either path is invalid or cross-kind, the source
    /// is missing or symlinked, the target already exists, or copying fails.
    pub fn copy_vault_file(
        &mut self,
        source_relative_path: &str,
        target_relative_path: &str,
    ) -> Result<VaultFileEntry, CoreError> {
        let source = RelativeVaultPath::parse(source_relative_path)?;
        let target = RelativeVaultPath::parse(target_relative_path)?;
        let source_is_nom = stratomicon_plugin::has_nom_extension(source.as_str());
        let target_is_nom = stratomicon_plugin::has_nom_extension(target.as_str());
        if source_is_nom != target_is_nom {
            return Err(if source_is_nom {
                CoreError::InvalidRelativeNomPath
            } else {
                CoreError::InvalidRelativeVaultPath
            });
        }

        if source_is_nom {
            let tab_width = self.config.document().editor_format_options().tab_width;
            let (entry, created_entity) = {
                let vault = self.vault.as_mut().ok_or(CoreError::VaultNotOpen)?;
                vault.copy_nom_file(&source, &target, &self.rulesets, tab_width)?
            };
            if let Some((entity_id, entity_directive)) = created_entity {
                self.emit_event(CoreEvent::EntityCreated {
                    entity_directive,
                    entity_id,
                    relative_path: entry.relative_path.clone(),
                });
            } else {
                self.emit_event(CoreEvent::VaultFileChanged {
                    change_kind: VaultFileChangeKind::Created,
                    relative_path: entry.relative_path.clone(),
                });
            }
            return Ok(entry);
        }

        let (canonical_root, vault_root) = {
            let vault = self.vault()?;
            (
                vault.canonical_root().to_path_buf(),
                vault.root_directory().to_path_buf(),
            )
        };
        let entry = files::copy_non_nom_vault_file(&canonical_root, &vault_root, &source, &target)?;
        self.record_log_lazy(
            LogLevel::Info,
            &LogSource::CoreSubsystem(LogSubsystem::Core),
            "vault_file.copy",
            None,
            |fields| {
                fields.insert("source_path".to_owned(), source.as_str().to_owned());
                fields.insert("target_path".to_owned(), entry.relative_path.clone());
            },
        );
        self.emit_event(CoreEvent::VaultFileChanged {
            change_kind: VaultFileChangeKind::Created,
            relative_path: entry.relative_path.clone(),
        });
        Ok(entry)
    }

    /// Permanently deletes a `.nom` or non-`.nom` vault file inside the open vault.
    ///
    /// Indexed `.nom` files delegate to [`Self::delete_entity`] so the `SQLite` index stays in sync.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when no vault is open, the path is invalid, missing, symlinked, or I/O fails.
    pub fn delete_vault_file(&mut self, relative_path: &str) -> Result<IndexStats, CoreError> {
        let validated = RelativeVaultPath::parse(relative_path)?;
        if stratomicon_plugin::has_nom_extension(validated.as_str()) {
            if let Some(entity_id) = self.vault()?.find_entity_id_by_path(validated.as_str())? {
                return self.delete_entity(&entity_id);
            }
        }
        let (canonical_root, vault_root) = {
            let vault = self.vault()?;
            (
                vault.canonical_root().to_path_buf(),
                vault.root_directory().to_path_buf(),
            )
        };
        files::delete_contained_vault_file(&canonical_root, &vault_root, &validated)?;
        let stats = self.vault()?.get_index_stats()?;
        self.record_log_lazy(
            LogLevel::Info,
            &LogSource::CoreSubsystem(LogSubsystem::Core),
            "vault_file.delete",
            None,
            |fields| {
                fields.insert("path".to_owned(), validated.as_str().to_owned());
            },
        );
        self.emit_event(CoreEvent::VaultFileChanged {
            change_kind: VaultFileChangeKind::Deleted,
            relative_path: validated.as_str().to_owned(),
        });
        Ok(stats)
    }

    /// Resolves effective declarative sync rules for a validated relative vault file path.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::InvalidRelativeVaultPath`] when `relative_path` fails validation.
    pub fn get_sync_rules_for(&self, relative_path: &str) -> Result<ResolvedSyncRules, CoreError> {
        let validated = RelativeVaultPath::parse(relative_path)?;
        Ok(self.plugins.sync_rules_for(validated.as_str()))
    }

    /// Lists all non-hidden regular files (`.nom` and non-`.nom`) in the open vault.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when no vault is open or file discovery fails.
    pub fn list_vault_files(&self) -> Result<Vec<VaultFileEntry>, CoreError> {
        self.vault()?.list_vault_files()
    }

    /// Moves or renames any `.nom` or non-`.nom` vault file inside the open vault.
    ///
    /// Canonical `.nom` files preserve their stable entity ID and update the `SQLite` index via
    /// [`Self::move_entity`]. Cross-kind moves between `.nom` and non-`.nom` extensions are rejected.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when no vault is open, either path is unsafe or cross-kind, the source
    /// is missing or symlinked, the target already exists, or the filesystem move fails.
    pub fn move_vault_file(
        &mut self,
        source_relative_path: &str,
        target_relative_path: &str,
    ) -> Result<MovedVaultFile, CoreError> {
        let source = RelativeVaultPath::parse(source_relative_path)?;
        let target = RelativeVaultPath::parse(target_relative_path)?;
        let source_is_nom = stratomicon_plugin::has_nom_extension(source.as_str());
        let target_is_nom = stratomicon_plugin::has_nom_extension(target.as_str());

        if source_is_nom {
            if !target_is_nom {
                return Err(CoreError::InvalidRelativeNomPath);
            }
            if let Some(entity_id) = self.vault()?.find_entity_id_by_path(source.as_str())? {
                let detail = self.move_entity(&entity_id, target.as_str())?;
                let size_bytes = u64::try_from(detail.raw_nom.len()).unwrap_or(u64::MAX);
                return Ok(MovedVaultFile {
                    entity_id: Some(detail.file.entity.id.clone()),
                    file_name: files::extract_file_name(&detail.relative_path),
                    is_nom: true,
                    new_relative_path: detail.relative_path.clone(),
                    old_relative_path: source.as_str().to_owned(),
                    size_bytes,
                    entity: Some(Box::new(detail)),
                });
            }

            let (canonical_root, vault_root) = {
                let vault = self.vault()?;
                (
                    vault.canonical_root().to_path_buf(),
                    vault.root_directory().to_path_buf(),
                )
            };
            let moved = files::move_unindexed_nom_vault_file(
                &canonical_root,
                &vault_root,
                &source,
                &target,
            )?;
            if moved.old_relative_path != moved.new_relative_path {
                self.emit_event(CoreEvent::VaultFileMoved {
                    new_relative_path: moved.new_relative_path.clone(),
                    old_relative_path: moved.old_relative_path.clone(),
                });
            }
            return Ok(moved);
        }
        if target_is_nom {
            return Err(CoreError::InvalidRelativeVaultPath);
        }

        let (canonical_root, vault_root) = {
            let vault = self.vault()?;
            (
                vault.canonical_root().to_path_buf(),
                vault.root_directory().to_path_buf(),
            )
        };
        let moved = files::move_non_nom_vault_file(&canonical_root, &vault_root, &source, &target)?;
        if moved.old_relative_path != moved.new_relative_path {
            self.record_log_lazy(
                LogLevel::Info,
                &LogSource::CoreSubsystem(LogSubsystem::Core),
                "vault_file.move",
                None,
                |fields| {
                    fields.insert("old_path".to_owned(), moved.old_relative_path.clone());
                    fields.insert("new_path".to_owned(), moved.new_relative_path.clone());
                },
            );
            self.emit_event(CoreEvent::VaultFileMoved {
                new_relative_path: moved.new_relative_path.clone(),
                old_relative_path: moved.old_relative_path.clone(),
            });
        }
        Ok(moved)
    }

    /// Classifies and opens any vault file applying native `.nom` routing, local `file-handling`
    /// preferences for known extensions, registered plugin dispatch, raw UTF-8 text, and binary fallback.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when no vault is open, the path is unsafe or missing, or reading fails.
    pub fn open_vault_file(
        &self,
        relative_path: &str,
        mime_type: Option<&str>,
    ) -> Result<OpenedVaultFile, CoreError> {
        let vault = self.vault()?;
        let validated = RelativeVaultPath::parse(relative_path)?;
        let absolute_path = files::resolve_contained_vault_file_with_root(
            vault.canonical_root(),
            vault.root_directory(),
            &validated,
        )?;
        let normalized = validated.as_str();
        if stratomicon_plugin::has_nom_extension(normalized) {
            return open_native_nom_file(vault, normalized, &self.rulesets);
        }

        let (sample, size_bytes) = files::read_classification_sample(&absolute_path)?;
        let extension = stratomicon_plugin::extract_lowercase_extension(normalized);
        let folder_path = files::extract_folder_path(normalized);
        let is_known_extension = extension.as_deref().is_some_and(|extension_token| {
            stratomicon_plugin::is_known_handled_extension(&self.plugins, extension_token)
        });
        let configured_override = if is_known_extension {
            self.configured_file_handler_override(extension.as_deref())
        } else {
            None
        };

        if configured_override == Some(FILE_HANDLER_EXTERNAL) {
            return Ok(OpenedVaultFile::ExternalOpen {
                detected_type: stratomicon_plugin::detect_binary_label(
                    normalized, mime_type, &sample,
                ),
                extension,
                file_name: files::extract_file_name(normalized),
                folder_path,
                relative_path: normalized.to_owned(),
                size_bytes,
                sync_rules: self.plugins.sync_rules_for(normalized),
            });
        }

        let dispatch = self.classify_with_file_handler_override(
            configured_override,
            normalized,
            mime_type,
            &sample,
            size_bytes,
        );

        match dispatch {
            FileDispatchResult::NativeNom => {
                open_native_nom_file(vault, normalized, &self.rulesets)
            }
            FileDispatchResult::PluginHandled { .. } => Ok(OpenedVaultFile::PluginHandled {
                dispatch,
                file_name: files::extract_file_name(normalized),
                relative_path: normalized.to_owned(),
                size_bytes,
                sync_rules: self.plugins.sync_rules_for(normalized),
            }),
            FileDispatchResult::RawText { size_bytes } => {
                let content = files::read_bounded_raw_text(&absolute_path)?;
                Ok(OpenedVaultFile::RawText {
                    content,
                    file_name: files::extract_file_name(normalized),
                    relative_path: normalized.to_owned(),
                    size_bytes,
                    sync_rules: self.plugins.sync_rules_for(normalized),
                })
            }
            FileDispatchResult::BinaryUnsupported {
                detected_type,
                size_bytes,
            } => Ok(OpenedVaultFile::BinaryUnsupported {
                detected_type,
                extension,
                file_name: files::extract_file_name(normalized),
                folder_path,
                is_known_extension,
                relative_path: normalized.to_owned(),
                size_bytes,
                sync_rules: self.plugins.sync_rules_for(normalized),
            }),
        }
    }

    /// Copies any vault file on behalf of `plugin_id` after enforcing `file:write`.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when the plugin is missing, disabled, lacks `file:write`, or copying fails.
    pub fn plugin_copy_vault_file(
        &mut self,
        plugin_id: &str,
        source_relative_path: &str,
        target_relative_path: &str,
    ) -> Result<VaultFileEntry, CoreError> {
        self.plugins
            .require_permission(plugin_id, PluginPermission::FileWrite)?;
        self.copy_vault_file(source_relative_path, target_relative_path)
    }

    /// Permanently deletes any vault file on behalf of `plugin_id` after enforcing `file:write`.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when the plugin is missing, disabled, lacks `file:write`, or deletion fails.
    pub fn plugin_delete_vault_file(
        &mut self,
        plugin_id: &str,
        relative_path: &str,
    ) -> Result<IndexStats, CoreError> {
        self.plugins
            .require_permission(plugin_id, PluginPermission::FileWrite)?;
        self.delete_vault_file(relative_path)
    }

    /// Resolves declarative sync rules on behalf of `plugin_id` after enforcing `sync:rules`.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when the plugin is missing, disabled, lacks `sync:rules`, or path validation fails.
    pub fn plugin_get_sync_rules_for(
        &self,
        plugin_id: &str,
        relative_path: &str,
    ) -> Result<ResolvedSyncRules, CoreError> {
        self.plugins
            .require_permission(plugin_id, PluginPermission::SyncRules)?;
        self.get_sync_rules_for(relative_path)
    }

    /// Moves or renames any vault file on behalf of `plugin_id` after enforcing `file:write`.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when the plugin is missing, disabled, lacks `file:write`, or moving fails.
    pub fn plugin_move_vault_file(
        &mut self,
        plugin_id: &str,
        source_relative_path: &str,
        target_relative_path: &str,
    ) -> Result<MovedVaultFile, CoreError> {
        self.plugins
            .require_permission(plugin_id, PluginPermission::FileWrite)?;
        self.move_vault_file(source_relative_path, target_relative_path)
    }

    /// Reads a bounded vault file as base64 on behalf of `plugin_id` after enforcing `file:read`.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when the plugin is missing, disabled, lacks `file:read`, or reading fails.
    pub fn plugin_read_vault_file_base64(
        &self,
        plugin_id: &str,
        relative_path: &str,
    ) -> Result<VaultBinaryFile, CoreError> {
        let handle = self.plugin_resolve_vault_file_handle(plugin_id, relative_path)?;
        handle.read_base64()
    }

    /// Resolves a validated off-lock vault file handle on behalf of `plugin_id` after enforcing `file:read`.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when the plugin is missing, disabled, lacks `file:read`, or path resolution fails.
    pub fn plugin_resolve_vault_file_handle(
        &self,
        plugin_id: &str,
        relative_path: &str,
    ) -> Result<ResolvedVaultFileHandle, CoreError> {
        self.plugins
            .require_permission(plugin_id, PluginPermission::FileRead)?;
        self.resolve_vault_file_handle(relative_path)
    }

    /// Writes a non-`.nom` UTF-8 plain-text file on behalf of `plugin_id` after enforcing `file:write`.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when the plugin is missing, disabled, lacks `file:write`, or saving fails.
    pub fn plugin_save_raw_text_file(
        &mut self,
        plugin_id: &str,
        relative_path: &str,
        content: &str,
    ) -> Result<RawTextFileDetail, CoreError> {
        self.plugins
            .require_permission(plugin_id, PluginPermission::FileWrite)?;
        self.save_raw_text_file(relative_path, content)
    }

    /// Reads a bounded vault file as base64 for transport-agnostic plugin previews.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when no vault is open, the path is invalid/missing, or size exceeds bounds.
    pub fn read_vault_file_base64(
        &self,
        relative_path: &str,
    ) -> Result<VaultBinaryFile, CoreError> {
        let handle = self.resolve_vault_file_handle(relative_path)?;
        handle.read_base64()
    }

    /// Reads raw bytes and inferred MIME type of a bounded file contained inside the open vault.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when no vault is open, the path is invalid/missing, or size exceeds bounds.
    pub fn read_vault_file_bytes(
        &self,
        relative_path: &str,
    ) -> Result<(Vec<u8>, &'static str), CoreError> {
        let handle = self.resolve_vault_file_handle(relative_path)?;
        let bytes = handle.read_bounded_bytes()?;
        Ok((bytes, handle.content_type()))
    }

    /// Resolves and verifies a self-contained handle to an existing contained vault file for off-lock I/O.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when no vault is open, the path is unsafe, or the file does not exist.
    pub fn resolve_vault_file_handle(
        &self,
        relative_path: &str,
    ) -> Result<ResolvedVaultFileHandle, CoreError> {
        let vault = self.vault()?;
        let validated = RelativeVaultPath::parse(relative_path)?;
        let canonical_path = files::resolve_contained_vault_file_with_root(
            vault.canonical_root(),
            vault.root_directory(),
            &validated,
        )?;
        Ok(ResolvedVaultFileHandle {
            canonical_path,
            content_type: mime_type_for_path(validated.as_str()),
            file_name: files::extract_file_name(validated.as_str()),
            relative_path: validated.as_str().to_owned(),
        })
    }

    /// Resolves and verifies the canonical on-disk path of an existing vault file for OS external open.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when no vault is open, the path is unsafe, or the file does not exist.
    pub fn resolve_vault_file_path(&self, relative_path: &str) -> Result<PathBuf, CoreError> {
        self.resolve_vault_file_handle(relative_path)
            .map(|handle| handle.canonical_path)
    }

    /// Writes an unmodified non-`.nom` UTF-8 plain-text file atomically inside the open vault.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when no vault is open, the path targets `.nom`, bounds fail, or I/O fails.
    pub fn save_raw_text_file(
        &mut self,
        relative_path: &str,
        content: &str,
    ) -> Result<RawTextFileDetail, CoreError> {
        let validated = RelativeVaultPath::parse(relative_path)?;
        let sync_rules = self.plugins.sync_rules_for(validated.as_str());
        let (canonical_root, vault_root) = {
            let vault = self.vault()?;
            (
                vault.canonical_root().to_path_buf(),
                vault.root_directory().to_path_buf(),
            )
        };
        let saved = files::save_raw_text_in_vault(
            &canonical_root,
            &vault_root,
            validated.as_str(),
            content,
            sync_rules,
        )?;
        self.emit_event(CoreEvent::VaultFileChanged {
            change_kind: VaultFileChangeKind::Modified,
            relative_path: validated.as_str().to_owned(),
        });
        Ok(saved)
    }
}

/// Loads any `.nom` file (valid or Layer-1-invalid) from the active vault service for `open_vault_file`.
fn open_native_nom_file(
    vault: &VaultService,
    normalized_path: &str,
    registry: &CompiledRegistry,
) -> Result<OpenedVaultFile, CoreError> {
    let nom_path = RelativeNomPath::parse(normalized_path)?;
    vault.open_nom_file(&nom_path, registry)
}
