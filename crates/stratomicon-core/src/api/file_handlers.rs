// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Thin [`CoreApi`] facade delegating file-handler and link-handler preference operations to
//! [`crate::services::ConfigService`].

use crate::api::CoreApi;
use crate::error::CoreError;
use crate::services::EventLogSink;
use crate::storage::files::{FileHandlerPreferenceEntry, LinkHandlerPreferenceEntry};

impl CoreApi {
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
