// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Thin [`CoreApi`] facade exposing hierarchical vault image XMP tag queries, single-file updates,
//! and bounded multi-file batch add/remove mutations.

use std::collections::BTreeMap;

use stratomicon_library::{normalize_tag_key, normalize_tag_list, MAX_TAGS_PER_FILE};

use crate::api::CoreApi;
use crate::error::CoreError;
use crate::mutation::MutationOrigin;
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
        let remove_keys: Vec<String> = normalized_remove
            .iter()
            .map(|tag| normalize_tag_key(tag))
            .collect();

        // Ensure a vault is open before iterating.
        let _ = self.read_handle.get_index_health()?;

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
                if !remove_keys.iter().any(|removed| removed == &key) {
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
            match self.set_vault_file_tags(&current.relative_path, &next_tags) {
                Ok(detail) => updated.push(detail),
                Err(error) => failed.push(BatchFileTagFailure {
                    code: error.code().to_owned(),
                    message: error.to_string(),
                    relative_path: path.clone(),
                }),
            }
        }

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
}
