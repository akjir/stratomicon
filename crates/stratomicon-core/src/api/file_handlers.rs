// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Thin [`CoreApi`] facade delegating file-handler preference operations to [`crate::services::ConfigService`].

use crate::api::CoreApi;
use crate::error::CoreError;
use crate::services::EventLogSink;
use crate::storage::files::FileHandlerPreferenceEntry;

impl CoreApi {
    /// Lists all known non-`.nom` extensions with active plugin options, persisted overrides,
    /// and effective file handling routing sorted alphabetically by extension.
    #[must_use]
    pub fn list_file_handlers(&self) -> Vec<FileHandlerPreferenceEntry> {
        self.config.list_file_handlers(self.plugins.registry())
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
}
