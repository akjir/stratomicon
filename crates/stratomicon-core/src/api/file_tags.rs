// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Thin [`CoreApi`] facade exposing hierarchical vault image XMP tag queries, single-file updates,
//! and bounded multi-file batch add/remove mutations.

use std::collections::{BTreeMap, BTreeSet};

use stratomicon_library::{normalize_tag_key, normalize_tag_list, MAX_TAGS_PER_FILE};
use stratomicon_plugin::PluginPermission;

use crate::api::CoreApi;
use crate::error::CoreError;
use crate::logging::{LogLevel, LogSource, LogSubsystem};
use crate::mutation::MutationOrigin;
use crate::services::EventLogSink;
use crate::storage::file_tags::{
    BatchFileTagFailure, BatchUpdateVaultFileTagsResult, VaultFileTagDetail, VaultFileTagFilter,
    VaultFileTagsListing, MAX_BATCH_FILE_TAG_PATHS,
};

impl CoreApi {
    /// Applies bounded tag additions and removals across up to [`MAX_BATCH_FILE_TAG_PATHS`] vault
    /// images, persisting each image through `MutationCoordinator` and collecting per-file results.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when no vault is open, the path batch exceeds
    /// [`MAX_BATCH_FILE_TAG_PATHS`], or any requested tag in `add_tags` or `remove_tags` is invalid.
    pub fn batch_update_vault_file_tags(
        &mut self,
        relative_paths: &[String],
        add_tags: &[String],
        remove_tags: &[String],
    ) -> Result<BatchUpdateVaultFileTagsResult, CoreError> {
        let origin = MutationOrigin::from_active_source(self.active_source);
        self.batch_update_vault_file_tags_with_origin(relative_paths, add_tags, remove_tags, origin)
    }

    /// Applies bounded tag additions and removals with explicit [`MutationOrigin`] attribution.
    fn batch_update_vault_file_tags_with_origin(
        &mut self,
        relative_paths: &[String],
        add_tags: &[String],
        remove_tags: &[String],
        origin: MutationOrigin,
    ) -> Result<BatchUpdateVaultFileTagsResult, CoreError> {
        if relative_paths.len() > MAX_BATCH_FILE_TAG_PATHS {
            return Err(CoreError::InvalidQuery {
                detail: format!(
                    "Batch image tag update exceeds maximum of {MAX_BATCH_FILE_TAG_PATHS} paths."
                ),
            });
        }
        let normalized_add =
            normalize_tag_list(add_tags).map_err(|error| CoreError::InvalidQuery {
                detail: error.to_string(),
            })?;
        let normalized_remove =
            normalize_tag_list(remove_tags).map_err(|error| CoreError::InvalidQuery {
                detail: error.to_string(),
            })?;
        let remove_keys: BTreeSet<String> = normalized_remove
            .iter()
            .map(|tag| normalize_tag_key(tag))
            .collect();

        // Ensure a vault is open before iterating.
        let _ = self.read_handle.get_index_health()?;
        let storage_mode = self.settings.image_tag_storage_mode();

        let mut updated = Vec::new();
        let mut failed = Vec::new();

        for path in relative_paths {
            let current = match self.get_vault_file_tags(path) {
                Ok(detail) => detail,
                Err(error) => {
                    failed.push(BatchFileTagFailure {
                        code: error.code().to_owned(),
                        message: error.to_string(),
                        relative_path: path.clone(),
                    });
                    continue;
                }
            };

            let mut merged: BTreeMap<String, String> = BTreeMap::new();
            for existing in current.tags {
                let key = normalize_tag_key(&existing);
                if !remove_keys.contains(&key) {
                    merged.insert(key, existing);
                }
            }
            let mut exceeded_cap = false;
            for added in &normalized_add {
                let key = normalize_tag_key(added);
                if !merged.contains_key(&key) {
                    if merged.len() >= MAX_TAGS_PER_FILE {
                        exceeded_cap = true;
                        break;
                    }
                    merged.insert(key, added.clone());
                }
            }
            if exceeded_cap {
                let err = CoreError::InvalidQuery {
                    detail: format!("Tag count exceeds maximum of {MAX_TAGS_PER_FILE} per file."),
                };
                failed.push(BatchFileTagFailure {
                    code: err.code().to_owned(),
                    message: err.to_string(),
                    relative_path: path.clone(),
                });
                continue;
            }
            let next_tags: Vec<String> = merged.into_values().collect();
            let outcome = match self.mutation_coordinator(origin) {
                Ok(mut coordinator) => coordinator.set_vault_file_tags(
                    &current.relative_path,
                    &next_tags,
                    storage_mode,
                ),
                Err(error) => Err(error),
            };
            match outcome {
                Ok(detail) => updated.push(detail),
                Err(error) => failed.push(BatchFileTagFailure {
                    code: error.code().to_owned(),
                    message: error.to_string(),
                    relative_path: path.clone(),
                }),
            }
        }

        let vault_epoch = self.vault_session.vault_epoch();
        let active_source = self.active_source;
        let updated_count = updated.len();
        let failed_count = failed.len();
        let requested_count = relative_paths.len();
        let level = if failed_count > 0 {
            LogLevel::Warn
        } else {
            LogLevel::Info
        };
        let mut sink = EventLogSink::new(
            &mut self.events,
            self.logging.store_mut(),
            vault_epoch,
            active_source,
        );
        sink.record_log_lazy(
            level,
            &LogSource::CoreSubsystem(LogSubsystem::Core),
            "vault_file.tags.batch_updated",
            None,
            |fields| {
                fields.insert("failed_count".to_owned(), failed_count.to_string());
                fields.insert("requested_count".to_owned(), requested_count.to_string());
                fields.insert("updated_count".to_owned(), updated_count.to_string());
            },
        );

        Ok(BatchUpdateVaultFileTagsResult { failed, updated })
    }

    /// Reads hierarchical XMP tags for one vault image (via `SQLite` cache with disk fallback when
    /// degraded or uncached).
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when no vault is open, the path is unsafe, excluded, non-image, or missing.
    pub fn get_vault_file_tags(
        &self,
        relative_path: &str,
    ) -> Result<VaultFileTagDetail, CoreError> {
        self.read_handle.get_vault_file_tags(relative_path)
    }

    /// Lists indexed image tag summaries and rolled-up hierarchical tag counts matching `filter`.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when no vault is open, `filter` is invalid, or the index is degraded.
    pub fn list_vault_file_tags(
        &self,
        filter: &VaultFileTagFilter,
    ) -> Result<VaultFileTagsListing, CoreError> {
        self.read_handle.list_vault_file_tags(filter)
    }

    /// Replaces hierarchical XMP tags for one vault image using the active `core.image_tag_storage`
    /// policy (`"sidecar"` default or `"embedded"` opt-in), updates `SQLite`, and publishes
    /// [`crate::CoreEvent::VaultFileTagsUpdated`].
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when no vault is open, the path is unsafe/excluded/non-image/missing,
    /// any tag fails canonical validation, or persistence fails.
    pub fn set_vault_file_tags(
        &mut self,
        relative_path: &str,
        tags: &[String],
    ) -> Result<VaultFileTagDetail, CoreError> {
        let storage_mode = self.settings.image_tag_storage_mode();
        let origin = MutationOrigin::from_active_source(self.active_source);
        let mut coordinator = self.mutation_coordinator(origin)?;
        coordinator.set_vault_file_tags(relative_path, tags, storage_mode)
    }

    /// Applies bounded tag additions and removals across vault images on behalf of `plugin_id`
    /// after enforcing `file:write`.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when the plugin lacks `file:write`, no vault is open, the batch cap
    /// is exceeded, or any tag is invalid.
    pub fn plugin_batch_update_vault_file_tags(
        &mut self,
        plugin_id: &str,
        relative_paths: &[String],
        add_tags: &[String],
        remove_tags: &[String],
    ) -> Result<BatchUpdateVaultFileTagsResult, CoreError> {
        if let Err(error) = self
            .plugins
            .require_permission(plugin_id, PluginPermission::FileWrite)
        {
            self.log_plugin_permission_denied(
                plugin_id,
                PluginPermission::FileWrite,
                "plugin_batch_update_vault_file_tags",
                &error,
            );
            return Err(error);
        }
        let origin = MutationOrigin::plugin(self.active_source);
        self.batch_update_vault_file_tags_with_origin(relative_paths, add_tags, remove_tags, origin)
    }

    /// Reads hierarchical XMP tags for one vault image on behalf of `plugin_id` (`file:read`).
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when the plugin lacks `file:read`, no vault is open, or the target
    /// path is invalid, excluded, non-image, or missing.
    pub fn plugin_get_vault_file_tags(
        &self,
        plugin_id: &str,
        relative_path: &str,
    ) -> Result<VaultFileTagDetail, CoreError> {
        if let Err(error) = self
            .plugins
            .require_permission(plugin_id, PluginPermission::FileRead)
        {
            self.log_plugin_permission_denied_readonly(
                plugin_id,
                PluginPermission::FileRead,
                "plugin_get_vault_file_tags",
                &error,
            );
            return Err(error);
        }
        self.get_vault_file_tags(relative_path)
    }

    /// Lists indexed image tag summaries and rolled-up counts on behalf of `plugin_id` (`file:read`).
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when the plugin lacks `file:read`, no vault is open, or `filter` fails.
    pub fn plugin_list_vault_file_tags(
        &self,
        plugin_id: &str,
        filter: &VaultFileTagFilter,
    ) -> Result<VaultFileTagsListing, CoreError> {
        if let Err(error) = self
            .plugins
            .require_permission(plugin_id, PluginPermission::FileRead)
        {
            self.log_plugin_permission_denied_readonly(
                plugin_id,
                PluginPermission::FileRead,
                "plugin_list_vault_file_tags",
                &error,
            );
            return Err(error);
        }
        self.list_vault_file_tags(filter)
    }

    /// Replaces hierarchical XMP tags for one vault image on behalf of `plugin_id` (`file:write`).
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when the plugin lacks `file:write`, no vault is open, the target path
    /// is invalid/excluded/non-image/missing, or persistence fails.
    pub fn plugin_set_vault_file_tags(
        &mut self,
        plugin_id: &str,
        relative_path: &str,
        tags: &[String],
    ) -> Result<VaultFileTagDetail, CoreError> {
        if let Err(error) = self
            .plugins
            .require_permission(plugin_id, PluginPermission::FileWrite)
        {
            self.log_plugin_permission_denied(
                plugin_id,
                PluginPermission::FileWrite,
                "plugin_set_vault_file_tags",
                &error,
            );
            return Err(error);
        }
        let storage_mode = self.settings.image_tag_storage_mode();
        let origin = MutationOrigin::plugin(self.active_source);
        let mut coordinator = self.mutation_coordinator(origin)?;
        coordinator.set_vault_file_tags(relative_path, tags, storage_mode)
    }
}
