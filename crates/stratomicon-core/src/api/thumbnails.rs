// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Thin [`CoreApi`] facade exposing the central thumbnail runtime, off-lock vault thumbnail
//! preparation, Tier B structured vault previews, cache inspection/clearing, and desktop system
//! thumbnail provider resolution.

use std::path::PathBuf;
use std::sync::Arc;

use stratomicon_library::{
    extract_relative_file_name, mime_type_for_path, sha256_hex, ThumbnailBucket,
};
use stratomicon_plugin::{
    has_nom_extension, PluginPermission, PreparedWasmInvocation, ResolvedThumbnailProvider,
};

use crate::api::CoreApi;
use crate::error::CoreError;
use crate::logging::{LogLevel, LogSubsystem};
use crate::runtime::{RelativeFolderPath, RelativeVaultPath};
use crate::services::DocumentService;
use crate::storage::files::OpenedVaultFile;
use crate::thumbnails::{
    build_folder_preview_with_exclusions, build_nom_entity_preview_with_exclusions,
    build_regular_file_preview, FilePreview, OsThumbnailBackend, PreparedThumbnailJob,
    ThumbnailCacheStats, ThumbnailClearReport, ThumbnailConfig, ThumbnailDomain,
    ThumbnailResolution, ThumbnailRuntime, DEFAULT_THUMBNAIL_CACHE_MAX_MB,
    DEFAULT_THUMBNAIL_MAX_SOURCE_MB, MAX_THUMBNAIL_CACHE_MAX_MB, MAX_THUMBNAIL_MAX_SOURCE_MB,
    MIN_THUMBNAIL_CACHE_MAX_MB, MIN_THUMBNAIL_MAX_SOURCE_MB,
};

impl CoreApi {
    /// Clears every cached thumbnail file across both `vault/` and `system/` partitions on disk.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] if the cache root directory is symlinked.
    pub fn clear_thumbnail_cache(&self) -> Result<ThumbnailClearReport, CoreError> {
        let report = self.thumbnails.clear_all()?;
        let _ = self.logging.record_readonly_lazy(
            LogLevel::Info,
            LogSubsystem::Core,
            "thumbnail.cache.cleared",
            None,
            |fields| {
                fields.insert(
                    "deleted_files".to_owned(),
                    report.removed_entries.to_string(),
                );
                fields.insert(
                    "reclaimed_bytes".to_owned(),
                    report.removed_bytes.to_string(),
                );
                fields.insert("scope".to_owned(), "all".to_owned());
            },
        );
        Ok(report)
    }

    /// Returns live disk usage statistics across both `vault/` and `system/` thumbnail cache partitions.
    #[must_use]
    pub fn get_thumbnail_cache_stats(&self) -> ThumbnailCacheStats {
        self.thumbnails.stats(self.thumbnail_config())
    }

    /// Builds a pure-data Tier B [`FilePreview`] for a vault file, `.nom` entity, or vault folder,
    /// enforcing `file:read` for plugin callers and `core.excluded_paths` with zero existence oracle.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when no vault is open, permission is denied, the path is invalid or
    /// excluded, or the target is missing/unreadable.
    pub fn inspect_vault_file_preview(
        &self,
        relative_path: &str,
        caller_plugin_id: Option<&str>,
    ) -> Result<FilePreview, CoreError> {
        if let Some(plugin_id) = caller_plugin_id {
            if let Err(error) = self
                .plugins
                .require_permission(plugin_id, PluginPermission::FileRead)
            {
                self.log_plugin_permission_denied_readonly(
                    plugin_id,
                    PluginPermission::FileRead,
                    "inspect_vault_file_preview",
                    &error,
                );
                return Err(error);
            }
        }
        let open_vault = self.vault_session.open_vault_ref()?;
        let trimmed = relative_path.trim().trim_end_matches('/');
        if trimmed.is_empty() {
            let folder_name = open_vault.files().root_directory().file_name().map_or_else(
                || "Vault".to_owned(),
                |name| name.to_string_lossy().into_owned(),
            );
            return build_folder_preview_with_exclusions(
                open_vault.files().canonical_root(),
                &folder_name,
                Some(open_vault.files().exclusions()),
                "",
                true,
            );
        }

        if let Ok(validated_folder) = RelativeFolderPath::parse(trimmed) {
            if open_vault
                .files()
                .exclusions()
                .is_dir_excluded(validated_folder.as_str())
            {
                return Err(CoreError::PathExcluded);
            }
            if let Ok(canonical_dir) = open_vault
                .files()
                .resolve_contained_directory(&validated_folder)
            {
                let canonical_relative = open_vault.files().canonical_relative_path(&canonical_dir);
                let effective_prefix = canonical_relative
                    .as_deref()
                    .unwrap_or(validated_folder.as_str());
                if open_vault
                    .files()
                    .exclusions()
                    .is_dir_excluded(effective_prefix)
                {
                    return Err(CoreError::PathExcluded);
                }
                let folder_name = extract_relative_file_name(effective_prefix);
                return build_folder_preview_with_exclusions(
                    &canonical_dir,
                    folder_name,
                    Some(open_vault.files().exclusions()),
                    effective_prefix,
                    true,
                );
            }
        }

        let validated_file = RelativeVaultPath::parse(trimmed)?;
        if open_vault
            .files()
            .exclusions()
            .is_file_excluded(validated_file.as_str())
        {
            return Err(CoreError::PathExcluded);
        }

        if has_nom_extension(validated_file.as_str()) {
            let handle =
                DocumentService::resolve_vault_file_handle(open_vault, validated_file.as_str())?;
            if let Ok(OpenedVaultFile::NomEntity { detail, .. }) = DocumentService::open_vault_file(
                open_vault,
                validated_file.as_str(),
                None,
                self.plugins.registry(),
                self.plugins.ruleset_registry(),
                &self.settings,
            ) {
                let size_bytes = u64::try_from(detail.raw_nom.len()).unwrap_or(u64::MAX);
                return Ok(build_nom_entity_preview_with_exclusions(
                    &detail,
                    size_bytes,
                    Some(open_vault.files().exclusions()),
                ));
            }
            let file_name = extract_relative_file_name(validated_file.as_str());
            return build_regular_file_preview(handle.canonical_path(), file_name, "text/plain");
        }

        let handle =
            DocumentService::resolve_vault_file_handle(open_vault, validated_file.as_str())?;
        let file_name = extract_relative_file_name(validated_file.as_str());
        let mime_type = mime_type_for_path(validated_file.as_str());
        build_regular_file_preview(handle.canonical_path(), file_name, mime_type)
    }

    /// Resolves and prepares the winning active, WASM-approved plugin `thumbnail_provider` that
    /// opted into `supports_system_files true` for an out-of-vault desktop file.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when a matched plugin's WASM command fails preparation.
    pub fn prepare_system_thumbnail_provider(
        &self,
        file_name: &str,
        mime_type: Option<&str>,
    ) -> Result<Option<(ResolvedThumbnailProvider, PreparedWasmInvocation)>, CoreError> {
        let Some(resolved) = self
            .plugins
            .registry()
            .resolve_thumbnail_provider(file_name, mime_type, true)
        else {
            return Ok(None);
        };
        let prepared = self.plugins.registry().prepare_thumbnail_provider_command(
            &resolved.plugin_id,
            &resolved.provider.wasm_command,
        )?;
        Ok(Some((resolved, prepared)))
    }

    /// Validates permissions, path safety, exclusions, and active providers while holding `CoreApi`,
    /// returning a self-contained [`PreparedThumbnailJob`] ready to execute off-lock via [`ThumbnailRuntime`].
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when no vault is open, the caller lacks `file:read`, the path is
    /// excluded/invalid/missing, or a matched plugin provider fails WASM preparation.
    pub fn prepare_vault_thumbnail(
        &self,
        relative_path: &str,
        bucket: ThumbnailBucket,
        caller_plugin_id: Option<&str>,
    ) -> Result<PreparedThumbnailJob, CoreError> {
        if let Some(plugin_id) = caller_plugin_id {
            if let Err(error) = self
                .plugins
                .require_permission(plugin_id, PluginPermission::FileRead)
            {
                self.log_plugin_permission_denied_readonly(
                    plugin_id,
                    PluginPermission::FileRead,
                    "prepare_vault_thumbnail",
                    &error,
                );
                return Err(error);
            }
        }
        let open_vault = self.vault_session.open_vault_ref()?;
        let handle = DocumentService::resolve_vault_file_handle(open_vault, relative_path)?;
        let normalized_relative = handle.relative_path().to_owned();
        let file_name = extract_relative_file_name(&normalized_relative).to_owned();
        if has_nom_extension(&normalized_relative) {
            return Err(CoreError::ThumbnailUnsupportedType);
        }

        let bare_mime = handle
            .content_type()
            .split(';')
            .next()
            .map_or("application/octet-stream", str::trim)
            .to_ascii_lowercase();
        let plugin_provider = match self.plugins.registry().resolve_thumbnail_provider(
            &file_name,
            Some(&bare_mime),
            false,
        ) {
            Some(resolved) => {
                let prepared = self.plugins.registry().prepare_thumbnail_provider_command(
                    &resolved.plugin_id,
                    &resolved.provider.wasm_command,
                )?;
                Some((resolved, prepared))
            }
            None => None,
        };
        if plugin_provider.is_none() && bare_mime == "image/svg+xml" {
            return Err(CoreError::ThumbnailUnsupportedType);
        }

        let vault_id = self.active_vault_thumbnail_partition_id()?;
        Ok(PreparedThumbnailJob {
            bucket,
            canonical_path: handle.canonical_path().to_path_buf(),
            canonical_root: Some(open_vault.files().canonical_root().to_path_buf()),
            canonical_target: normalized_relative,
            config: self.thumbnail_config(),
            domain: ThumbnailDomain::Vault { vault_id },
            file_name,
            mime_type: bare_mime,
            plugin_provider,
            vault_epoch: self.vault_session.vault_epoch(),
        })
    }

    /// Synchronously prepares and executes a vault thumbnail request (convenience helper for tests
    /// and direct `CoreApi` callers; `CoreBridge` executes the prepared job off-lock).
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] on permission, exclusion, provider, OS backend, or validation failure.
    pub fn resolve_vault_thumbnail(
        &self,
        relative_path: &str,
        bucket: ThumbnailBucket,
        caller_plugin_id: Option<&str>,
    ) -> Result<ThumbnailResolution, CoreError> {
        let job = self.prepare_vault_thumbnail(relative_path, bucket, caller_plugin_id)?;
        self.thumbnails.execute_job(&job)
    }

    /// Replaces the active platform [`OsThumbnailBackend`] (used by Android Kotlin bridge and tests).
    pub fn set_os_thumbnail_backend(&self, backend: Arc<dyn OsThumbnailBackend>) {
        self.thumbnails.set_os_backend(backend);
    }

    /// Configures the disposable device-local directory storing segregated thumbnail cache partitions.
    pub fn set_thumbnail_cache_dir(&self, directory: PathBuf) {
        self.thumbnails.set_cache_root(directory);
    }

    /// Returns the effective `device` thumbnail disk-cache and source-size bounds from `settings.json`.
    #[must_use]
    pub fn thumbnail_config(&self) -> ThumbnailConfig {
        let doc = self.settings.effective();
        let max_cache_mb = doc
            .get_global_i64("thumbnails", "max_cache_mb")
            .and_then(|value| u64::try_from(value).ok())
            .filter(|value| {
                (MIN_THUMBNAIL_CACHE_MAX_MB..=MAX_THUMBNAIL_CACHE_MAX_MB).contains(value)
            })
            .unwrap_or(DEFAULT_THUMBNAIL_CACHE_MAX_MB);
        let max_source_mb = doc
            .get_global_i64("thumbnails", "max_source_file_mb")
            .and_then(|value| u64::try_from(value).ok())
            .filter(|value| {
                (MIN_THUMBNAIL_MAX_SOURCE_MB..=MAX_THUMBNAIL_MAX_SOURCE_MB).contains(value)
            })
            .unwrap_or(DEFAULT_THUMBNAIL_MAX_SOURCE_MB);
        ThumbnailConfig {
            max_cache_bytes: max_cache_mb.saturating_mul(1024 * 1024),
            max_source_bytes: max_source_mb.saturating_mul(1024 * 1024),
        }
    }

    /// Returns a cloned thread-safe handle to the central [`ThumbnailRuntime`] for off-lock execution.
    #[must_use]
    pub fn thumbnail_runtime(&self) -> Arc<ThumbnailRuntime> {
        Arc::clone(&self.thumbnails)
    }

    /// Computes the safe partition key identifying the currently open vault inside `vault/`.
    pub(crate) fn active_vault_thumbnail_partition_id(&self) -> Result<String, CoreError> {
        if let Some(vault_id) = self.settings.vault_local_id() {
            return Ok(vault_id.to_owned());
        }
        let open_vault = self.vault_session.open_vault_ref()?;
        let root_text = open_vault.files().canonical_root().to_string_lossy();
        let digest = sha256_hex(root_text.as_bytes());
        Ok(digest.chars().take(16).collect())
    }

    /// Purges the active vault's thumbnail cache partition (invoked when `core.excluded_paths` changes).
    pub(crate) fn clear_active_vault_thumbnail_cache(&self) {
        if let Ok(vault_id) = self.active_vault_thumbnail_partition_id() {
            let _ = self.thumbnails.clear_vault(&vault_id);
        }
    }
}
