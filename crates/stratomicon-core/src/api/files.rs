// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! File handler routing, sync rules lookup, and non-`.nom` vault file operations on [`CoreApi`].

use std::collections::{BTreeMap, BTreeSet};
use std::path::{Path, PathBuf};

use stratomicon_library::{encode_base64, mime_type_for_path};
use stratomicon_plugin::{
    FileClassifier, FileDispatchResult, PluginPermission, PluginRegistry, ResolvedSyncRules,
    KNOWN_HANDLED_EXTENSIONS,
};
use stratomicon_ruleset::CompiledRegistry;

use crate::api::CoreApi;
use crate::config::{ConfigScope, ConfigValue};
use crate::error::CoreError;
use crate::events::{CoreEvent, VaultFileChangeKind};
use crate::logging::{LogLevel, LogSource, LogSubsystem};
use crate::nom::IndexStats;
use crate::runtime::{RelativeNomPath, RelativeVaultPath};
use crate::storage::files::{
    self, FileHandlerPluginOption, FileHandlerPreferenceEntry, MovedVaultFile, OpenedVaultFile,
    RawTextFileDetail, VaultBinaryFile, VaultFileEntry, MAX_VAULT_BINARY_BYTES,
};
use crate::storage::fs_util::{read_regular_file_range, stat_regular_file_etag};
use crate::storage::vault::VaultService;

/// Handler value clearing an explicit extension override so automatic default routing applies.
const FILE_HANDLER_AUTO: &str = "auto";

/// Handler value routing a known extension to the operating system default application.
const FILE_HANDLER_EXTERNAL: &str = "external";

/// Handler value skipping plugin dispatch so a known extension uses built-in fallback rendering.
const FILE_HANDLER_NONE: &str = "none";

/// Prefix identifying an explicit plugin file handler (`plugin:<plugin_id>`).
const FILE_HANDLER_PLUGIN_PREFIX: &str = "plugin:";

/// `config.nom` module section storing local non-synced file handling overrides per extension (`STRAT-CONFIG 0.8.0`).
const FILE_HANDLING_CONFIG_SECTION: &str = "file-handling";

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

    /// Lists all known non-`.nom` extensions with active plugin options, persisted overrides,
    /// and effective file handling routing sorted alphabetically by extension.
    #[must_use]
    pub fn list_file_handlers(&self) -> Vec<FileHandlerPreferenceEntry> {
        let mut known_extensions = BTreeSet::new();
        for extension in KNOWN_HANDLED_EXTENSIONS {
            known_extensions.insert((*extension).to_owned());
        }
        for extension in self.plugins.active_file_handler_extensions() {
            known_extensions.insert(extension);
        }

        let configured_section = self
            .config
            .document()
            .get_module_section(FILE_HANDLING_CONFIG_SECTION);
        let mut entries = Vec::with_capacity(known_extensions.len());
        for extension in known_extensions {
            entries.push(build_file_handler_entry(
                &self.plugins,
                configured_section,
                &extension,
            ));
        }
        entries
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

    /// Sets or clears a local file handling override for a known non-`.nom` extension, persists it
    /// in `config.nom` under `file-handling`, emits [`CoreEvent::ConfigChanged`], and returns the
    /// refreshed [`FileHandlerPreferenceEntry`] list.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::UnsupportedFileHandlerExtension`] for `.nom` or unknown extensions,
    /// [`CoreError::InvalidFileHandlerSelection`] for invalid or non-matching handler targets,
    /// or [`CoreError`] when persisting `config.nom` fails.
    pub fn set_file_handler(
        &mut self,
        extension: &str,
        handler: &str,
    ) -> Result<Vec<FileHandlerPreferenceEntry>, CoreError> {
        let Some(normalized_extension) = stratomicon_plugin::normalize_handled_extension(extension)
        else {
            return Err(CoreError::UnsupportedFileHandlerExtension);
        };
        if !stratomicon_plugin::is_known_handled_extension(&self.plugins, &normalized_extension) {
            return Err(CoreError::UnsupportedFileHandlerExtension);
        }
        let Some(config_key) = stratomicon_plugin::extension_to_config_key(&normalized_extension)
        else {
            return Err(CoreError::UnsupportedFileHandlerExtension);
        };

        let validated_override =
            validate_file_handler_selection(&self.plugins, &normalized_extension, handler)?;
        let scope = ConfigScope::Module(FILE_HANDLING_CONFIG_SECTION.to_owned());
        let logged_handler = if let Some(handler_value) = validated_override {
            let parsed_spec = if handler_value == FILE_HANDLER_EXTERNAL {
                (FILE_HANDLER_EXTERNAL, None)
            } else if handler_value == FILE_HANDLER_NONE {
                (FILE_HANDLER_NONE, None)
            } else {
                let target_plugin = handler_value
                    .strip_prefix(FILE_HANDLER_PLUGIN_PREFIX)
                    .ok_or(CoreError::InvalidFileHandlerSelection)?;
                ("plugin", Some(target_plugin))
            };
            let _ = self
                .config
                .set_file_handler(&config_key, Some(parsed_spec))?;
            handler_value
        } else {
            let _ = self.config.set_file_handler(&config_key, None)?;
            FILE_HANDLER_AUTO.to_owned()
        };

        self.record_log_lazy(
            LogLevel::Info,
            &LogSource::CoreSubsystem(LogSubsystem::Core),
            "file_handling.set",
            None,
            |fields| {
                fields.insert("extension".to_owned(), normalized_extension);
                fields.insert("handler".to_owned(), logged_handler);
            },
        );
        self.emit_event(CoreEvent::ConfigChanged {
            keys: vec![config_key],
            scope,
        });
        Ok(self.list_file_handlers())
    }

    /// Classifies a non-`.nom` vault file honoring an optional local `file-handling` override.
    fn classify_with_file_handler_override(
        &self,
        configured_override: Option<&str>,
        normalized_path: &str,
        mime_type: Option<&str>,
        sample: &[u8],
        size_bytes: u64,
    ) -> FileDispatchResult {
        if configured_override == Some(FILE_HANDLER_NONE) {
            return FileClassifier::classify_without_plugins(
                normalized_path,
                mime_type,
                sample,
                size_bytes,
            );
        }
        if let Some(plugin_id) =
            configured_override.and_then(|value| value.strip_prefix(FILE_HANDLER_PLUGIN_PREFIX))
        {
            if let Some(resolved) =
                self.plugins
                    .resolve_file_handler_for_plugin(plugin_id, normalized_path, mime_type)
            {
                return FileDispatchResult::from_resolved_handler(resolved);
            }
        }
        FileClassifier::classify(
            &self.plugins,
            normalized_path,
            mime_type,
            sample,
            size_bytes,
        )
    }

    /// Reads the validated local file-handling override string for `extension` from `file-handling`.
    fn configured_file_handler_override(&self, extension: Option<&str>) -> Option<&str> {
        let config_key = extension.and_then(stratomicon_plugin::extension_to_config_key)?;
        parse_configured_file_handler(
            self.config
                .document()
                .get_module_str(FILE_HANDLING_CONFIG_SECTION, &config_key),
        )
    }
}

/// Builds one [`FileHandlerPreferenceEntry`] combining active plugin matches and local config overrides.
fn build_file_handler_entry(
    plugins: &PluginRegistry,
    configured_section: Option<&BTreeMap<String, ConfigValue>>,
    extension: &str,
) -> FileHandlerPreferenceEntry {
    let candidates = plugins.matching_file_handlers_for_extension(extension);
    let available_plugins: Vec<FileHandlerPluginOption> = candidates
        .into_iter()
        .map(|candidate| FileHandlerPluginOption {
            handler_id: format!("{FILE_HANDLER_PLUGIN_PREFIX}{}", candidate.plugin_id),
            origin: candidate.origin,
            plugin_id: candidate.plugin_id,
            plugin_name: candidate.plugin_name,
        })
        .collect();
    let default_plugin_id = available_plugins
        .first()
        .map(|option| option.plugin_id.clone());
    let configured_handler = configured_section
        .and_then(|section| {
            stratomicon_plugin::extension_to_config_key(extension).and_then(|key| section.get(&key))
        })
        .and_then(|value| match value {
            ConfigValue::String(text) => parse_configured_file_handler(Some(text.as_str())),
            ConfigValue::Bool(_) | ConfigValue::Integer(_) | ConfigValue::StringList(_) => None,
        })
        .map(str::to_owned);
    let effective_handler = resolve_effective_file_handler(
        configured_handler.as_deref(),
        &available_plugins,
        default_plugin_id.as_deref(),
    );

    FileHandlerPreferenceEntry {
        available_plugins,
        configured_handler,
        default_plugin_id,
        effective_handler,
        extension: extension.to_owned(),
        is_binary: stratomicon_plugin::is_known_binary_extension(extension),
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

/// Parses a stored `file-handling` string into a recognized override token.
fn parse_configured_file_handler(raw_value: Option<&str>) -> Option<&str> {
    let trimmed = raw_value?.trim();
    if trimmed == FILE_HANDLER_EXTERNAL || trimmed == FILE_HANDLER_NONE {
        return Some(trimmed);
    }
    let plugin_id = trimmed.strip_prefix(FILE_HANDLER_PLUGIN_PREFIX)?;
    if plugin_id.is_empty() {
        None
    } else {
        Some(trimmed)
    }
}

/// Computes the effective handler token from an optional stored override and active plugin options.
fn resolve_effective_file_handler(
    configured_handler: Option<&str>,
    available_plugins: &[FileHandlerPluginOption],
    default_plugin_id: Option<&str>,
) -> String {
    if let Some(configured) = configured_handler {
        if configured == FILE_HANDLER_EXTERNAL || configured == FILE_HANDLER_NONE {
            return configured.to_owned();
        }
        if let Some(plugin_id) = configured.strip_prefix(FILE_HANDLER_PLUGIN_PREFIX) {
            if available_plugins
                .iter()
                .any(|option| option.plugin_id == plugin_id)
            {
                return configured.to_owned();
            }
        }
    }
    default_plugin_id.map_or_else(
        || FILE_HANDLER_NONE.to_owned(),
        |plugin_id| format!("{FILE_HANDLER_PLUGIN_PREFIX}{plugin_id}"),
    )
}

/// Validates a requested handler selection (`"external"`, `"none"`, `"auto"`/`""`, or `"plugin:<id>"`).
fn validate_file_handler_selection(
    plugins: &PluginRegistry,
    normalized_extension: &str,
    raw_handler: &str,
) -> Result<Option<String>, CoreError> {
    let trimmed = raw_handler.trim();
    if trimmed.is_empty() || trimmed == FILE_HANDLER_AUTO {
        return Ok(None);
    }
    if trimmed == FILE_HANDLER_EXTERNAL || trimmed == FILE_HANDLER_NONE {
        return Ok(Some(trimmed.to_owned()));
    }
    let Some(plugin_id) = trimmed.strip_prefix(FILE_HANDLER_PLUGIN_PREFIX) else {
        return Err(CoreError::InvalidFileHandlerSelection);
    };
    if plugin_id.is_empty() {
        return Err(CoreError::InvalidFileHandlerSelection);
    }
    let matches_extension = plugins
        .matching_file_handlers_for_extension(normalized_extension)
        .into_iter()
        .any(|candidate| candidate.plugin_id == plugin_id);
    if matches_extension {
        Ok(Some(format!("{FILE_HANDLER_PLUGIN_PREFIX}{plugin_id}")))
    } else {
        Err(CoreError::InvalidFileHandlerSelection)
    }
}
