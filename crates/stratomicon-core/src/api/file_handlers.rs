// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Thin [`CoreApi`] facade delegating file-handler and link-handler preference operations to
//! [`crate::services::ConfigService`].

use std::path::Path;

use crate::api::CoreApi;
use crate::error::CoreError;
use crate::services::EventLogSink;
use crate::storage::files::{
    FileHandlerPreferenceEntry, LinkHandlerPreferenceEntry, SystemFileDispatch,
    VaultContainmentCheck,
};

impl CoreApi {
    /// Classifies an out-of-vault desktop file against local `Settings -> File handling` overrides
    /// and the active plugin `file_handler` registry using the same precedence as `open_vault_file`.
    #[must_use]
    pub fn classify_system_file(
        &self,
        file_name: &str,
        mime_type: Option<&str>,
        sample: &[u8],
        size_bytes: u64,
    ) -> SystemFileDispatch {
        self.config.classify_system_file(
            self.plugins.registry(),
            file_name,
            mime_type,
            sample,
            size_bytes,
        )
    }

    /// Checks whether a validated desktop absolute path resides inside the active vault root,
    /// rejecting vault-internal symlinks and classifying `.stratomicon/` or `core.excluded_paths`
    /// without probing leaf existence.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::FileNotFound`] when an in-vault, non-hidden, non-excluded target does
    /// not exist, or [`CoreError::Io`] on unexpected filesystem errors.
    pub fn inspect_system_path_in_vault(
        &self,
        absolute_path: &Path,
    ) -> Result<VaultContainmentCheck, CoreError> {
        match self.vault_session.open_vault_ref() {
            Ok(open_vault) => open_vault
                .files()
                .inspect_system_path_containment(absolute_path),
            Err(CoreError::VaultNotOpen) => Ok(VaultContainmentCheck::OutsideVault),
            Err(error) => Err(error),
        }
    }

    /// Lists all known non-`.nom` extensions with active plugin options, persisted overrides,
    /// and effective file handling routing sorted alphabetically by extension.
    #[must_use]
    pub fn list_file_handlers(&self) -> Vec<FileHandlerPreferenceEntry> {
        self.config.list_file_handlers(self.plugins.registry())
    }

    /// Lists all supported external link targets (`url`, `local_path`) with active plugin options,
    /// persisted overrides, and effective link routing.
    #[must_use]
    pub fn list_link_handlers(&self) -> Vec<LinkHandlerPreferenceEntry> {
        self.config.list_link_handlers(self.plugins.registry())
    }

    /// Sets or clears a local file handling override for a known non-`.nom` extension, persists it
    /// in `config.nom` under `file-handling`, emits [`crate::CoreEvent::ConfigChanged`], and returns the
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
        let mut sink = EventLogSink::new(
            &mut self.events,
            self.logging.store_mut(),
            self.vault_session.vault_epoch(),
            self.active_source,
        );
        self.config
            .set_file_handler(self.plugins.registry(), extension, handler, &mut sink)
    }

    /// Sets or clears a local link handling override for a supported external link target
    /// (`url` or `local_path`), persists it in `config.nom` under `link-handling`, emits
    /// [`crate::CoreEvent::ConfigChanged`], and returns the refreshed [`LinkHandlerPreferenceEntry`] list.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::UnsupportedLinkHandlerTarget`] for unknown link targets,
    /// [`CoreError::InvalidLinkHandlerSelection`] for invalid or non-matching handler targets,
    /// or [`CoreError`] when persisting `config.nom` fails.
    pub fn set_link_handler(
        &mut self,
        target: &str,
        handler: &str,
    ) -> Result<Vec<LinkHandlerPreferenceEntry>, CoreError> {
        let mut sink = EventLogSink::new(
            &mut self.events,
            self.logging.store_mut(),
            self.vault_session.vault_epoch(),
            self.active_source,
        );
        self.config
            .set_link_handler(self.plugins.registry(), target, handler, &mut sink)
    }
}
