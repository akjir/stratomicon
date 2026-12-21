// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Local file-handler preference listing, selection validation, and 4-stage override dispatch on [`CoreApi`].

use std::collections::{BTreeMap, BTreeSet};

use stratomicon_plugin::{
    FileClassifier, FileDispatchResult, PluginRegistry, KNOWN_HANDLED_EXTENSIONS,
};

use crate::api::CoreApi;
use crate::config::{ConfigScope, ConfigValue};
use crate::error::CoreError;
use crate::events::CoreEvent;
use crate::logging::{LogLevel, LogSource, LogSubsystem};
use crate::storage::files::{FileHandlerPluginOption, FileHandlerPreferenceEntry};

/// Handler value routing a known extension to the operating system default application.
pub(super) const FILE_HANDLER_EXTERNAL: &str = "external";

/// Handler value clearing an explicit extension override so automatic default routing applies.
const FILE_HANDLER_AUTO: &str = "auto";

/// Handler value skipping plugin dispatch so a known extension uses built-in fallback rendering.
const FILE_HANDLER_NONE: &str = "none";

/// Prefix identifying an explicit plugin file handler (`plugin:<plugin_id>`).
const FILE_HANDLER_PLUGIN_PREFIX: &str = "plugin:";

/// `config.nom` module section storing local non-synced file handling overrides per extension (`STRAT-CONFIG 0.8.0`).
const FILE_HANDLING_CONFIG_SECTION: &str = "file-handling";

impl CoreApi {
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
    pub(super) fn classify_with_file_handler_override(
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
    pub(super) fn configured_file_handler_override(&self, extension: Option<&str>) -> Option<&str> {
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
