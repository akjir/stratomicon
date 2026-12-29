// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Pure, I/O-free data model, defaults, bounds, and validation for scoped `config.nom` files.

use std::borrow::Cow;
use std::collections::BTreeMap;

use serde_json::{Map as JsonMap, Value as JsonValue};
use stratomicon_library::nom_base::model::is_forbidden_nom_scalar;
use stratomicon_library::{
    is_valid_entity_id, is_valid_identifier, NomUtcTimestamp, PathExclusionSet,
};

use crate::error::CoreError;
use crate::history::{
    HistoryRetentionPolicy, DEFAULT_HISTORY_MAX_AGE_DAYS, DEFAULT_HISTORY_MAX_ENTRIES_PER_DOCUMENT,
    DEFAULT_HISTORY_MAX_TOTAL_BYTES, MAX_HISTORY_AGE_DAYS, MAX_HISTORY_ENTRIES_PER_DOCUMENT,
    MAX_HISTORY_TOTAL_BYTES, MIN_HISTORY_AGE_DAYS, MIN_HISTORY_ENTRIES_PER_DOCUMENT,
    MIN_HISTORY_TOTAL_BYTES,
};
use crate::sync::webdav_config::{
    WebDavConfig, WebDavSyncMode, DEFAULT_WEBDAV_SYNC_INTERVAL_SECONDS,
    MAX_WEBDAV_SYNC_INTERVAL_SECONDS, MIN_WEBDAV_SYNC_INTERVAL_SECONDS,
};

/// Canonical filename for Stratomicon's plain-text configuration file.
pub const CONFIG_FILE_NAME: &str = "config.nom";

/// Default space indentation width used by the raw `.nom` editor and auto-formatter.
pub const DEFAULT_EDITOR_TAB_WIDTH: usize = 4;

/// Default loopback bind address for the embedded and standalone HTTP/MCP server.
pub const DEFAULT_SERVER_BIND_ADDRESS: &str = "127.0.0.1:3847";

/// Maximum permitted `config.nom` file size in bytes (256 KiB).
pub const MAX_CONFIG_FILE_BYTES: usize = 262_144;

/// Maximum permitted string elements inside a [`ConfigValue::StringList`].
pub const MAX_CONFIG_LIST_ITEMS: usize = 64;

/// Maximum permitted options inside a single module or plugin config scope.
pub const MAX_CONFIG_OPTIONS_PER_SCOPE: usize = 128;

/// Maximum permitted scopes (`section` and `plugin` blocks) inside one `config.nom`.
pub const MAX_CONFIG_SCOPES: usize = 128;

/// Maximum permitted byte length for a single string value inside `config.nom`.
pub const MAX_CONFIG_STRING_BYTES: usize = 4_096;

/// Maximum permitted indentation width in spaces for `.nom` editing and formatting.
pub const MAX_EDITOR_TAB_WIDTH: usize = 8;

/// Minimum permitted indentation width in spaces for `.nom` editing and formatting.
pub const MIN_EDITOR_TAB_WIDTH: usize = 1;

/// Maximum number of registered vaults stored inside `config.nom` (`STRAT-CONFIG-008`).
pub(crate) const MAX_KNOWN_VAULTS: usize = 64;

/// Maximum scopes permitted inside a resolved multi-tier [`ConfigDocument`] (defaults plus 3 tiers).
const MAX_RESOLVED_CONFIG_SCOPES: usize = 512;

/// Maximum options permitted inside one scope of a resolved multi-tier [`ConfigDocument`].
const MAX_RESOLVED_OPTIONS_PER_SCOPE: usize = 2_048;

/// Maximum elements inside a synthesized list projection (`plugins.disabled`,
/// `plugins.approved_external_wasm`, `vaults.vault_ids`).
const MAX_RESOLVED_SYNTHESIZED_LIST_ITEMS: usize = 2_048;

/// Validated, scoped plain-text configuration document pairing module and plugin sections.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ConfigDocument {
    sections: BTreeMap<ConfigScope, BTreeMap<String, ConfigValue>>,
}

impl ConfigDocument {
    /// Creates an empty [`ConfigDocument`] with zero sections for isolated single-tier projection.
    #[must_use]
    pub(crate) const fn empty() -> Self {
        Self {
            sections: BTreeMap::new(),
        }
    }

    /// Creates a [`ConfigDocument`] populated with canonical built-in defaults for
    /// `app`, `global`, `core`, `editor`, `logging`, `plugins`, `server`, and `sync`.
    #[must_use]
    pub fn with_defaults() -> Self {
        let mut sections = BTreeMap::new();

        let mut app = BTreeMap::new();
        app.insert(
            "context_menu_mode".to_owned(),
            ConfigValue::String("classic".to_owned()),
        );
        app.insert("radial_marking_mode".to_owned(), ConfigValue::Bool(true));
        app.insert(
            "radial_menu_trigger".to_owned(),
            ConfigValue::String("ctrl+right-click".to_owned()),
        );
        app.insert(
            "reduced_motion".to_owned(),
            ConfigValue::String("system".to_owned()),
        );
        app.insert(
            "restore_workspace_state".to_owned(),
            ConfigValue::Bool(true),
        );
        app.insert(
            "ribbon_order".to_owned(),
            ConfigValue::StringList(Vec::new()),
        );
        app.insert(
            "ui_density".to_owned(),
            ConfigValue::String("comfortable".to_owned()),
        );
        app.insert(
            "window_frame".to_owned(),
            ConfigValue::String("custom".to_owned()),
        );
        app.insert(
            "window_header_mode".to_owned(),
            ConfigValue::String("pinned".to_owned()),
        );
        app.insert("window_hover_focus".to_owned(), ConfigValue::Bool(false));
        sections.insert(ConfigScope::Module("app".to_owned()), app);

        let mut global = BTreeMap::new();
        global.insert("language".to_owned(), ConfigValue::String("en".to_owned()));
        global.insert("theme".to_owned(), ConfigValue::String("dark".to_owned()));
        sections.insert(ConfigScope::Module("global".to_owned()), global);

        let mut core = BTreeMap::new();
        core.insert(
            "excluded_paths".to_owned(),
            ConfigValue::StringList(Vec::new()),
        );
        core.insert("seed_starter_vault".to_owned(), ConfigValue::Bool(true));
        sections.insert(ConfigScope::Module("core".to_owned()), core);

        let mut editor = BTreeMap::new();
        editor.insert("auto_format".to_owned(), ConfigValue::Bool(true));
        editor.insert("auto_indent".to_owned(), ConfigValue::Bool(true));
        editor.insert(
            "tab_width".to_owned(),
            ConfigValue::Integer(i64::try_from(DEFAULT_EDITOR_TAB_WIDTH).unwrap_or(4)),
        );
        editor.insert("word_wrap".to_owned(), ConfigValue::Bool(false));
        sections.insert(ConfigScope::Module("editor".to_owned()), editor);

        let mut history = BTreeMap::new();
        history.insert("enabled".to_owned(), ConfigValue::Bool(true));
        history.insert(
            "excluded_paths".to_owned(),
            ConfigValue::StringList(Vec::new()),
        );
        history.insert(
            "max_age_days".to_owned(),
            ConfigValue::Integer(i64::from(DEFAULT_HISTORY_MAX_AGE_DAYS)),
        );
        history.insert(
            "max_entries_per_document".to_owned(),
            ConfigValue::Integer(
                i64::try_from(DEFAULT_HISTORY_MAX_ENTRIES_PER_DOCUMENT).unwrap_or(50),
            ),
        );
        history.insert(
            "max_total_bytes".to_owned(),
            ConfigValue::Integer(
                i64::try_from(DEFAULT_HISTORY_MAX_TOTAL_BYTES).unwrap_or(67_108_864),
            ),
        );
        sections.insert(ConfigScope::Module("history".to_owned()), history);

        let mut logging = BTreeMap::new();
        logging.insert("enabled".to_owned(), ConfigValue::Bool(false));
        logging.insert("include_plugins".to_owned(), ConfigValue::Bool(true));
        logging.insert("level".to_owned(), ConfigValue::String("info".to_owned()));
        sections.insert(ConfigScope::Module("logging".to_owned()), logging);

        let mut plugins = BTreeMap::new();
        plugins.insert("allow_external".to_owned(), ConfigValue::Bool(false));
        plugins.insert(
            "approved_external_wasm".to_owned(),
            ConfigValue::StringList(Vec::new()),
        );
        plugins.insert("disabled".to_owned(), ConfigValue::StringList(Vec::new()));
        plugins.insert("wasm_enabled".to_owned(), ConfigValue::Bool(true));
        sections.insert(ConfigScope::Module("plugins".to_owned()), plugins);

        let mut server = BTreeMap::new();
        server.insert(
            "allow_remote_vault_switch".to_owned(),
            ConfigValue::Bool(false),
        );
        server.insert("auto_start".to_owned(), ConfigValue::Bool(false));
        server.insert(
            "bind_address".to_owned(),
            ConfigValue::String(DEFAULT_SERVER_BIND_ADDRESS.to_owned()),
        );
        server.insert("mcp_enabled".to_owned(), ConfigValue::Bool(true));
        sections.insert(ConfigScope::Module("server".to_owned()), server);

        let mut sync = BTreeMap::new();
        sync.insert(
            "tombstone_retention_days".to_owned(),
            ConfigValue::Integer(30),
        );
        sync.insert(
            "webdav_allow_insecure_local_http".to_owned(),
            ConfigValue::Bool(false),
        );
        sync.insert(
            "webdav_base_path".to_owned(),
            ConfigValue::String(String::new()),
        );
        sync.insert("webdav_enabled".to_owned(), ConfigValue::Bool(false));
        sync.insert(
            "webdav_sync_interval_seconds".to_owned(),
            ConfigValue::Integer(
                i64::try_from(DEFAULT_WEBDAV_SYNC_INTERVAL_SECONDS).unwrap_or(300),
            ),
        );
        sync.insert(
            "webdav_sync_mode".to_owned(),
            ConfigValue::String(WebDavSyncMode::Manual.as_str().to_owned()),
        );
        sync.insert("webdav_url".to_owned(), ConfigValue::String(String::new()));
        sync.insert(
            "webdav_username".to_owned(),
            ConfigValue::String(String::new()),
        );
        sections.insert(ConfigScope::Module("sync".to_owned()), sync);

        Self { sections }
    }

    /// Looks up one option inside `scope`.
    #[must_use]
    pub fn get(&self, scope: &ConfigScope, key: &str) -> Option<&ConfigValue> {
        let normalized = normalize_scope_ref(scope);
        self.sections
            .get(normalized.as_ref())
            .and_then(|map| map.get(key))
    }

    /// Reads a boolean option value from `scope` when present and typed as [`ConfigValue::Bool`].
    #[must_use]
    pub fn get_bool(&self, scope: &ConfigScope, key: &str) -> Option<bool> {
        match self.get(scope, key) {
            Some(ConfigValue::Bool(flag)) => Some(*flag),
            _ => None,
        }
    }

    /// Reads an integer option value from `scope` when present and typed as [`ConfigValue::Integer`].
    #[must_use]
    pub fn get_i64(&self, scope: &ConfigScope, key: &str) -> Option<i64> {
        match self.get(scope, key) {
            Some(ConfigValue::Integer(number)) => Some(*number),
            _ => None,
        }
    }

    /// Reads a boolean option from a module scope without allocating a [`ConfigScope`].
    #[must_use]
    pub fn get_module_bool(&self, module: &str, key: &str) -> Option<bool> {
        match self.get_module_section(module).and_then(|map| map.get(key)) {
            Some(ConfigValue::Bool(flag)) => Some(*flag),
            _ => None,
        }
    }

    /// Reads an integer option from a module scope without allocating a [`ConfigScope`].
    #[must_use]
    pub fn get_module_i64(&self, module: &str, key: &str) -> Option<i64> {
        match self.get_module_section(module).and_then(|map| map.get(key)) {
            Some(ConfigValue::Integer(number)) => Some(*number),
            _ => None,
        }
    }

    /// Looks up a module section by borrowed name without allocating a [`ConfigScope`].
    ///
    /// Normalizes legacy `"file_handling"` to canonical `"file-handling"`.
    #[must_use]
    pub fn get_module_section(&self, module: &str) -> Option<&BTreeMap<String, ConfigValue>> {
        let normalized = if module == "file_handling" {
            "file-handling"
        } else {
            module
        };
        self.sections
            .iter()
            .find_map(|(scope, options)| match scope {
                ConfigScope::Module(name) if name == normalized => Some(options),
                ConfigScope::Module(_) | ConfigScope::Plugin(_) => None,
            })
    }

    /// Reads a string option from a module scope without allocating a [`ConfigScope`].
    #[must_use]
    pub fn get_module_str(&self, module: &str, key: &str) -> Option<&str> {
        match self.get_module_section(module).and_then(|map| map.get(key)) {
            Some(ConfigValue::String(text)) => Some(text.as_str()),
            _ => None,
        }
    }

    /// Reads a string-list option from a module scope without allocating a [`ConfigScope`].
    #[must_use]
    pub fn get_module_string_list(&self, module: &str, key: &str) -> Option<&[String]> {
        match self.get_module_section(module).and_then(|map| map.get(key)) {
            Some(ConfigValue::StringList(items)) => Some(items.as_slice()),
            _ => None,
        }
    }

    /// Returns a cloned map of all options stored under `scope` (empty when absent).
    #[must_use]
    pub fn get_section(&self, scope: &ConfigScope) -> BTreeMap<String, ConfigValue> {
        let normalized = normalize_scope_ref(scope);
        self.sections
            .get(normalized.as_ref())
            .cloned()
            .unwrap_or_default()
    }

    /// Reads a string option value from `scope` when present and typed as [`ConfigValue::String`].
    #[must_use]
    pub fn get_str(&self, scope: &ConfigScope, key: &str) -> Option<&str> {
        match self.get(scope, key) {
            Some(ConfigValue::String(text)) => Some(text.as_str()),
            _ => None,
        }
    }

    /// Reads a string-list option value from `scope` when present and typed as [`ConfigValue::StringList`].
    #[must_use]
    pub fn get_string_list(&self, scope: &ConfigScope, key: &str) -> Option<&[String]> {
        match self.get(scope, key) {
            Some(ConfigValue::StringList(items)) => Some(items.as_slice()),
            _ => None,
        }
    }

    /// Inserts missing built-in default options without overwriting existing user values.
    pub fn merge_defaults(&mut self) {
        let defaults = Self::with_defaults();
        for (scope, default_options) in defaults.sections {
            let target_section = self.sections.entry(scope).or_default();
            merge_section_defaults(target_section, default_options);
        }
    }

    /// Removes an option from `scope`, pruning the section if it becomes empty and is a plugin scope.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when `scope` or `key` fails identifier validation.
    pub fn remove(&mut self, scope: &ConfigScope, key: &str) -> Result<bool, CoreError> {
        let normalized = normalize_scope_ref(scope);
        normalized.validate()?;
        if !is_valid_option_key_for_scope(normalized.as_ref(), key) {
            return Err(CoreError::ConfigInvalidKey);
        }

        let removed = self
            .sections
            .get_mut(normalized.as_ref())
            .and_then(|options| options.remove(key))
            .is_some();

        let should_prune = matches!(normalized.as_ref(), ConfigScope::Plugin(_))
            && self
                .sections
                .get(normalized.as_ref())
                .is_some_and(BTreeMap::is_empty);
        if should_prune {
            self.sections.remove(normalized.as_ref());
        }
        Ok(removed)
    }

    /// Converts all options stored under `scope` into a canonical JSON object map.
    #[must_use]
    pub fn section_to_json(&self, scope: &ConfigScope) -> JsonMap<String, JsonValue> {
        let normalized = normalize_scope_ref(scope);
        self.sections
            .get(normalized.as_ref())
            .map_or_else(JsonMap::new, config_section_to_json)
    }

    /// Returns a read-only view of all configured module and plugin scopes.
    #[must_use]
    pub const fn sections(&self) -> &BTreeMap<ConfigScope, BTreeMap<String, ConfigValue>> {
        &self.sections
    }

    /// Validates and sets `key` to `value` inside `scope`.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when identifiers, value bounds, or section/option caps are violated.
    pub fn set(
        &mut self,
        scope: ConfigScope,
        key: &str,
        value: ConfigValue,
    ) -> Result<(), CoreError> {
        let scope = normalize_scope_owned(scope);
        scope.validate()?;
        if !is_valid_option_key_for_scope(&scope, key) {
            return Err(CoreError::ConfigInvalidKey);
        }
        value.validate()?;

        if !self.sections.contains_key(&scope) && self.sections.len() >= MAX_CONFIG_SCOPES {
            return Err(CoreError::ConfigMaxScopesExceeded {
                max_scopes: MAX_CONFIG_SCOPES,
            });
        }
        let section = self.sections.entry(scope).or_default();
        if !section.contains_key(key) && section.len() >= MAX_CONFIG_OPTIONS_PER_SCOPE {
            return Err(CoreError::ConfigMaxOptionsExceeded {
                max_options: MAX_CONFIG_OPTIONS_PER_SCOPE,
            });
        }
        section.insert(key.to_owned(), value);
        Ok(())
    }

    /// Validates all scopes, option keys, values, and collection bounds.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when any structural or size constraint is violated.
    pub fn validate(&self) -> Result<(), CoreError> {
        if self.sections.len() > MAX_RESOLVED_CONFIG_SCOPES {
            return Err(CoreError::ConfigMaxScopesExceeded {
                max_scopes: MAX_RESOLVED_CONFIG_SCOPES,
            });
        }
        for (scope, options) in &self.sections {
            scope.validate()?;
            if options.len() > MAX_RESOLVED_OPTIONS_PER_SCOPE {
                return Err(CoreError::ConfigMaxOptionsExceeded {
                    max_options: MAX_RESOLVED_OPTIONS_PER_SCOPE,
                });
            }
            validate_section_options(scope, options)?;
        }
        Ok(())
    }

    /// Constructs a validated single-tier [`ConfigDocument`] from parsed scoped sections.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when any scope, key, value, or single-tier bound fails validation.
    pub(crate) fn from_sections(
        sections: BTreeMap<ConfigScope, BTreeMap<String, ConfigValue>>,
    ) -> Result<Self, CoreError> {
        if sections.len() > MAX_CONFIG_SCOPES {
            return Err(CoreError::ConfigMaxScopesExceeded {
                max_scopes: MAX_CONFIG_SCOPES,
            });
        }
        let mut normalized_sections = BTreeMap::new();
        for (raw_scope, options) in sections {
            let scope = normalize_scope_owned(raw_scope);
            scope.validate()?;
            if options.len() > MAX_CONFIG_OPTIONS_PER_SCOPE {
                return Err(CoreError::ConfigMaxOptionsExceeded {
                    max_options: MAX_CONFIG_OPTIONS_PER_SCOPE,
                });
            }
            for (key, value) in &options {
                if !is_valid_option_key_for_scope(&scope, key) {
                    return Err(CoreError::ConfigInvalidKey);
                }
                value.validate()?;
            }
            if normalized_sections.insert(scope, options).is_some() {
                return Err(CoreError::ConfigInvalidScope);
            }
        }
        Ok(Self {
            sections: normalized_sections,
        })
    }

    /// Resolves normalized raw `.nom` auto-formatting and tab-width options from `editor`.
    #[must_use]
    pub(crate) fn editor_format_options(&self) -> NomFormatOptions {
        let auto_format = self
            .get_module_bool("editor", "auto_format")
            .unwrap_or(true);
        let tab_width = match self.get_module_i64("editor", "tab_width") {
            Some(value) if value >= 1 => usize::try_from(value)
                .unwrap_or(MAX_EDITOR_TAB_WIDTH)
                .clamp(MIN_EDITOR_TAB_WIDTH, MAX_EDITOR_TAB_WIDTH),
            _ => DEFAULT_EDITOR_TAB_WIDTH,
        };
        NomFormatOptions {
            auto_format,
            tab_width,
        }
    }

    /// Resolves effective local version history retention and privacy policy from `history`.
    #[must_use]
    pub(crate) fn history_retention_policy(&self) -> HistoryRetentionPolicy {
        let enabled = self.get_module_bool("history", "enabled").unwrap_or(true);
        let max_entries_per_document =
            match self.get_module_i64("history", "max_entries_per_document") {
                Some(value) if value >= 1 => usize::try_from(value)
                    .unwrap_or(MAX_HISTORY_ENTRIES_PER_DOCUMENT)
                    .clamp(
                        MIN_HISTORY_ENTRIES_PER_DOCUMENT,
                        MAX_HISTORY_ENTRIES_PER_DOCUMENT,
                    ),
                _ => DEFAULT_HISTORY_MAX_ENTRIES_PER_DOCUMENT,
            };
        let max_age_days = match self.get_module_i64("history", "max_age_days") {
            Some(value) if value >= 1 => u32::try_from(value)
                .unwrap_or(MAX_HISTORY_AGE_DAYS)
                .clamp(MIN_HISTORY_AGE_DAYS, MAX_HISTORY_AGE_DAYS),
            _ => DEFAULT_HISTORY_MAX_AGE_DAYS,
        };
        let max_total_bytes = match self.get_module_i64("history", "max_total_bytes") {
            Some(value) if value >= 1 => u64::try_from(value)
                .unwrap_or(MAX_HISTORY_TOTAL_BYTES)
                .clamp(MIN_HISTORY_TOTAL_BYTES, MAX_HISTORY_TOTAL_BYTES),
            _ => DEFAULT_HISTORY_MAX_TOTAL_BYTES,
        };
        let excluded_paths = match self
            .get_module_section("history")
            .and_then(|map| map.get("excluded_paths"))
        {
            Some(ConfigValue::StringList(items)) => items.clone(),
            Some(ConfigValue::String(single)) if !single.trim().is_empty() => vec![single.clone()],
            _ => Vec::new(),
        };
        HistoryRetentionPolicy {
            enabled,
            excluded_paths,
            max_age_days,
            max_entries_per_document,
            max_total_bytes,
        }
    }

    /// Resolves the configured `sync.tombstone_retention_days` clamped to `1..=3650`
    /// (falling back to default `30` when absent or `< 1`).
    #[must_use]
    pub(crate) fn tombstone_retention_days(&self) -> i64 {
        match self.get_module_i64("sync", "tombstone_retention_days") {
            Some(days) if days >= 1 => days.clamp(1, 3_650),
            _ => 30,
        }
    }

    /// Resolves raw vault-level path exclusion patterns configured under `core.excluded_paths`.
    #[must_use]
    pub(crate) fn vault_excluded_paths(&self) -> Vec<String> {
        match self
            .get_module_section("core")
            .and_then(|map| map.get("excluded_paths"))
        {
            Some(ConfigValue::StringList(items)) => items.clone(),
            Some(ConfigValue::String(single)) if !single.trim().is_empty() => vec![single.clone()],
            _ => Vec::new(),
        }
    }

    /// Builds a compiled [`PathExclusionSet`] from effective `core.excluded_paths` using OS-native
    /// path case sensitivity.
    #[must_use]
    pub(crate) fn vault_exclusion_rules(&self) -> PathExclusionSet {
        let patterns = self.vault_excluded_paths();
        if patterns.is_empty() {
            PathExclusionSet::empty()
        } else {
            PathExclusionSet::new(&patterns)
        }
    }

    /// Resolves effective vault-local `WebDAV` sync configuration from `section "sync"` (never containing secrets).
    #[must_use]
    pub(crate) fn webdav_sync_config(&self) -> WebDavConfig {
        let allow_insecure_local_http = self
            .get_module_bool("sync", "webdav_allow_insecure_local_http")
            .unwrap_or(false);
        let base_path = self
            .get_module_str("sync", "webdav_base_path")
            .map_or_default(str::trim)
            .to_owned();
        let enabled = self
            .get_module_bool("sync", "webdav_enabled")
            .unwrap_or(false);
        let endpoint_url = self
            .get_module_str("sync", "webdav_url")
            .map_or_default(str::trim)
            .to_owned();
        let sync_interval_seconds =
            match self.get_module_i64("sync", "webdav_sync_interval_seconds") {
                Some(seconds) if seconds >= 1 => u64::try_from(seconds)
                    .unwrap_or(MAX_WEBDAV_SYNC_INTERVAL_SECONDS)
                    .clamp(
                        MIN_WEBDAV_SYNC_INTERVAL_SECONDS,
                        MAX_WEBDAV_SYNC_INTERVAL_SECONDS,
                    ),
                _ => DEFAULT_WEBDAV_SYNC_INTERVAL_SECONDS,
            };
        let sync_mode = self
            .get_module_str("sync", "webdav_sync_mode")
            .and_then(WebDavSyncMode::from_str_name)
            .unwrap_or(WebDavSyncMode::Manual);
        let username = self
            .get_module_str("sync", "webdav_username")
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .map(str::to_owned);
        WebDavConfig {
            allow_insecure_local_http,
            base_path,
            enabled,
            endpoint_url,
            sync_interval_seconds,
            sync_mode,
            username,
            ..WebDavConfig::default()
        }
    }

    /// Inserts or updates a resolved option projected from validated `STRAT-CONFIG` tier files,
    /// validating scope, key, and scalar strings without applying single-tier scope or list caps
    /// to multi-tier unions and synthesized projections.
    pub(super) fn upsert_resolved_option(
        &mut self,
        scope: ConfigScope,
        key: &str,
        value: ConfigValue,
    ) -> Result<(), CoreError> {
        let scope = normalize_scope_owned(scope);
        scope.validate()?;
        if !is_valid_option_key_for_scope(&scope, key) {
            return Err(CoreError::ConfigInvalidKey);
        }
        validate_option_value_for_scope(&scope, key, &value)?;

        if !self.sections.contains_key(&scope) && self.sections.len() >= MAX_RESOLVED_CONFIG_SCOPES
        {
            return Err(CoreError::ConfigMaxScopesExceeded {
                max_scopes: MAX_RESOLVED_CONFIG_SCOPES,
            });
        }
        let section = self.sections.entry(scope).or_default();
        if !section.contains_key(key) && section.len() >= MAX_RESOLVED_OPTIONS_PER_SCOPE {
            return Err(CoreError::ConfigMaxOptionsExceeded {
                max_options: MAX_RESOLVED_OPTIONS_PER_SCOPE,
            });
        }
        section.insert(key.to_owned(), value);
        Ok(())
    }
}

/// Identifies the owning namespace of every configuration option in `config.nom`.
#[derive(Clone, Debug, Eq, Hash, Ord, PartialEq, PartialOrd)]
pub enum ConfigScope {
    /// Core or application module namespace (`app`, `core`, `file-handling`, `global`, `logging`, `plugins`, `server`, `sync`, ...).
    Module(String),
    /// Plugin-owned namespace keyed by stable plugin identifier (`pdf`, `tiertask`, ...).
    Plugin(String),
}

impl ConfigScope {
    /// Constructs a validated module configuration scope (`<module>` in `STRAT-CONFIG 0.8.0`).
    ///
    /// Normalizes legacy `"file_handling"` to canonical `"file-handling"`.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::ConfigInvalidScope`] if `name` is not a valid lowercase identifier.
    pub fn module(name: impl Into<String>) -> Result<Self, CoreError> {
        let raw = name.into();
        let normalized = if raw == "file_handling" {
            "file-handling".to_owned()
        } else {
            raw
        };
        let scope = Self::Module(normalized);
        scope.validate()?;
        Ok(scope)
    }

    /// Constructs a validated plugin configuration scope (`plugin "<plugin_id>"`).
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::ConfigInvalidScope`] if `plugin_id` is not a valid lowercase identifier.
    pub fn plugin(plugin_id: impl Into<String>) -> Result<Self, CoreError> {
        let scope = Self::Plugin(plugin_id.into());
        scope.validate()?;
        Ok(scope)
    }

    /// Returns the scope category identifier (`"module"` or `"plugin"`).
    #[must_use]
    pub const fn kind_str(&self) -> &'static str {
        match self {
            Self::Module(_) => "module",
            Self::Plugin(_) => "plugin",
        }
    }

    /// Returns the validated module or plugin name string.
    #[must_use]
    pub fn name(&self) -> &str {
        match self {
            Self::Module(name) | Self::Plugin(name) => name.as_str(),
        }
    }

    /// Validates that the scope identifier follows Stratomicon's lowercase identifier rules.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::ConfigInvalidScope`] when invalid.
    pub fn validate(&self) -> Result<(), CoreError> {
        if is_valid_identifier(self.name()) {
            Ok(())
        } else {
            Err(CoreError::ConfigInvalidScope)
        }
    }
}

/// Complete configuration snapshot returned by [`crate::CoreApi`] config operations.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ConfigSnapshot {
    /// Active on-disk `config.nom` file path, when persistence is attached.
    pub config_path: Option<String>,
    /// Validated in-memory configuration document.
    pub document: ConfigDocument,
    /// Exact canonical `config.nom` representation.
    pub raw_nom: String,
}

/// Configuration storage tier (`STRAT-CONFIG-003`).
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum ConfigTier {
    /// Device-local global configuration (`<app_local_data_dir>/config.nom`, never synced).
    Device,
    /// Per-vault device-local override (`<app_local_data_dir>/vaults/<vault_id>/config.nom`, never synced).
    VaultLocal,
    /// Sync-eligible vault configuration (`<vault>/.stratomicon/config.nom`).
    VaultShared,
}

impl ConfigTier {
    /// Returns the exact canonical `BareWord` token for this tier (`STRAT-CONFIG-004`).
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Device => "device",
            Self::VaultLocal => "vault_local",
            Self::VaultShared => "vault_shared",
        }
    }

    /// Parses a `tier` field `BareWord` token.
    #[must_use]
    pub fn from_token(raw: &str) -> Option<Self> {
        match raw {
            "device" => Some(Self::Device),
            "vault_local" => Some(Self::VaultLocal),
            "vault_shared" => Some(Self::VaultShared),
            _ => None,
        }
    }
}

/// Typed scalar or string-list value stored inside `config.nom`.
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum ConfigValue {
    /// Boolean flag (`true` or `false`).
    Bool(bool),
    /// Signed 64-bit integer value.
    Integer(i64),
    /// Bounded UTF-8 string value.
    String(String),
    /// Bounded ordered list of UTF-8 string values.
    StringList(Vec<String>),
}

impl ConfigValue {
    /// Validates string byte length, control characters, and list cardinality bounds.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when bounds or control-character checks fail.
    pub fn validate(&self) -> Result<(), CoreError> {
        match self {
            Self::Bool(_) | Self::Integer(_) => Ok(()),
            Self::String(text) => validate_config_string(text),
            Self::StringList(items) => {
                if items.len() > MAX_CONFIG_LIST_ITEMS {
                    return Err(CoreError::ConfigValueTooLarge {
                        length: items.len(),
                        max_length: MAX_CONFIG_LIST_ITEMS,
                    });
                }
                for item in items {
                    validate_config_string(item)?;
                }
                Ok(())
            }
        }
    }
}

/// Normalized `.nom` formatting preferences derived from `section "editor"` in `config.nom`.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) struct NomFormatOptions {
    /// Whether valid raw `.nom` saves reformat and re-indent source text before writing to disk.
    pub auto_format: bool,
    /// Number of ASCII spaces emitted per indentation level (`1..=8`).
    pub tab_width: usize,
}

impl Default for NomFormatOptions {
    fn default() -> Self {
        Self {
            auto_format: true,
            tab_width: DEFAULT_EDITOR_TAB_WIDTH,
        }
    }
}

/// Persisted per-plugin policy record inside `plugins` -> `plugin <plugin_id> { ... }`.
#[derive(Clone, Debug, Default, Eq, PartialEq)]
pub(crate) struct StoredPluginPolicy {
    /// Sorted list of explicitly approved desktop host permissions (`system_fs:*`, `os:launch`).
    pub(crate) approved_permissions: Vec<String>,
    /// True when an `approved_permissions` field appeared explicitly in the source sub-block.
    pub(crate) approved_permissions_present: bool,
    /// Explicit enablement flag (`Some(false)` disables; `None` or `Some(true)` enables).
    pub(crate) enabled: Option<bool>,
    /// Optional UTC timestamp when desktop host permissions were approved.
    pub(crate) permissions_approved_at: Option<NomUtcTimestamp>,
    /// Optional 64-char lowercase SHA-256 hex digest pinned when desktop host permissions were approved.
    pub(crate) permissions_sha256: Option<String>,
    /// True when external WASM execution was explicitly approved by the user.
    pub(crate) wasm_approved: bool,
    /// Optional UTC timestamp when `wasm_approved` was granted.
    pub(crate) wasm_approved_at: Option<NomUtcTimestamp>,
    /// True when a `wasm_approved` field appeared explicitly in the source sub-block.
    pub(crate) wasm_approved_present: bool,
    /// Optional 64-char lowercase SHA-256 hex digest pinned at WASM approval time.
    pub(crate) wasm_sha256: Option<String>,
}

/// Persisted registered vault entry inside `vaults` -> `vault <10-char Base62 id> { path "..." }`.
#[derive(Clone, Debug, Eq, PartialEq)]
pub(crate) struct StoredVaultRecord {
    /// Stable 10-character Base62 vault identifier (`[0-9A-Za-z]{10}`).
    pub(crate) id: String,
    /// Normalized full directory path on disk.
    pub(crate) path: String,
}

/// Converts a [`ConfigValue`] into its canonical JSON representation.
#[must_use]
pub fn config_value_to_json(value: &ConfigValue) -> JsonValue {
    match value {
        ConfigValue::Bool(flag) => JsonValue::Bool(*flag),
        ConfigValue::Integer(number) => JsonValue::from(*number),
        ConfigValue::String(text) => JsonValue::String(text.clone()),
        ConfigValue::StringList(items) => JsonValue::Array(
            items
                .iter()
                .map(|item| JsonValue::String(item.clone()))
                .collect(),
        ),
    }
}

/// Parses a JSON scalar or string-array value into a validated [`ConfigValue`].
///
/// # Errors
///
/// Returns [`CoreError::ConfigInvalidValue`] for unsupported JSON shapes,
/// [`CoreError::ConfigControlCharacter`] for forbidden control characters, or
/// [`CoreError::ConfigValueTooLarge`] when a string exceeds [`MAX_CONFIG_STRING_BYTES`] or an
/// array exceeds [`MAX_CONFIG_LIST_ITEMS`].
pub fn json_to_config_value(value: &JsonValue) -> Result<ConfigValue, CoreError> {
    match value {
        JsonValue::Bool(flag) => Ok(ConfigValue::Bool(*flag)),
        JsonValue::Number(number) => number
            .as_i64()
            .map(ConfigValue::Integer)
            .ok_or(CoreError::ConfigInvalidValue { line: 1 }),
        JsonValue::String(text) => {
            validate_config_string(text)?;
            Ok(ConfigValue::String(text.clone()))
        }
        JsonValue::Array(items) => {
            if items.len() > MAX_CONFIG_LIST_ITEMS {
                return Err(CoreError::ConfigValueTooLarge {
                    length: items.len(),
                    max_length: MAX_CONFIG_LIST_ITEMS,
                });
            }
            for item in items {
                let text = item
                    .as_str()
                    .ok_or(CoreError::ConfigInvalidValue { line: 1 })?;
                validate_config_string(text)?;
            }
            let mut strings = Vec::with_capacity(items.len());
            for item in items {
                if let Some(text) = item.as_str() {
                    strings.push(text.to_owned());
                }
            }
            Ok(ConfigValue::StringList(strings))
        }
        JsonValue::Null | JsonValue::Object(_) => Err(CoreError::ConfigInvalidValue { line: 1 }),
    }
}

/// Converts a scoped option map into a JSON object map.
#[must_use]
pub(crate) fn config_section_to_json(
    options: &BTreeMap<String, ConfigValue>,
) -> JsonMap<String, JsonValue> {
    let mut map = JsonMap::with_capacity(options.len());
    for (key, value) in options {
        map.insert(key.clone(), config_value_to_json(value));
    }
    map
}

/// Returns true when `key` is a valid option key inside `scope` (accepting Base62 vault IDs in `vaults`).
#[must_use]
pub(crate) fn is_valid_option_key_for_scope(scope: &ConfigScope, key: &str) -> bool {
    if matches!(scope, ConfigScope::Module(name) if name == "vaults") && is_valid_entity_id(key) {
        return true;
    }
    is_valid_identifier(key)
}

/// Returns true when `(scope, key)` is a synthesized list projection derived from nested sub-blocks.
fn is_synthesized_list_projection(scope: &ConfigScope, key: &str) -> bool {
    matches!(
        (scope, key),
        (
            ConfigScope::Module(module),
            "approved_external_wasm" | "disabled"
        ) if module == "plugins"
    ) || matches!(
        (scope, key),
        (ConfigScope::Module(module), "vault_ids") if module == "vaults"
    )
}

/// Inserts missing default options from `defaults` into `target` without overwriting existing keys.
fn merge_section_defaults(
    target: &mut BTreeMap<String, ConfigValue>,
    defaults: BTreeMap<String, ConfigValue>,
) {
    for (key, value) in defaults {
        target.entry(key).or_insert(value);
    }
}

/// Normalizes legacy `ConfigScope::Module("file_handling")` to canonical `"file-handling"`.
fn normalize_scope_owned(scope: ConfigScope) -> ConfigScope {
    match scope {
        ConfigScope::Module(name) if name == "file_handling" => {
            ConfigScope::Module("file-handling".to_owned())
        }
        other => other,
    }
}

/// Borrows `scope` without allocation unless normalizing legacy `ConfigScope::Module("file_handling")`.
fn normalize_scope_ref(scope: &ConfigScope) -> Cow<'_, ConfigScope> {
    match scope {
        ConfigScope::Module(name) if name == "file_handling" => {
            Cow::Owned(ConfigScope::Module("file-handling".to_owned()))
        }
        other => Cow::Borrowed(other),
    }
}

/// Validates a single config string value against byte bounds and `NOM-LEX-001` forbidden scalars.
fn validate_config_string(text: &str) -> Result<(), CoreError> {
    if text.len() > MAX_CONFIG_STRING_BYTES {
        return Err(CoreError::ConfigValueTooLarge {
            length: text.len(),
            max_length: MAX_CONFIG_STRING_BYTES,
        });
    }
    let has_forbidden_scalar = text
        .chars()
        .any(|scalar| !matches!(scalar, '\n' | '\r' | '\t') && is_forbidden_nom_scalar(scalar));
    if has_forbidden_scalar {
        return Err(CoreError::ConfigControlCharacter { line: 1 });
    }
    Ok(())
}

/// Validates `value` for `(scope, key)`, allowing synthesized multi-tier list projections up to
/// [`MAX_RESOLVED_SYNTHESIZED_LIST_ITEMS`] while enforcing standard single-field bounds elsewhere.
fn validate_option_value_for_scope(
    scope: &ConfigScope,
    key: &str,
    value: &ConfigValue,
) -> Result<(), CoreError> {
    if let ConfigValue::StringList(items) = value {
        if is_synthesized_list_projection(scope, key) {
            if items.len() > MAX_RESOLVED_SYNTHESIZED_LIST_ITEMS {
                return Err(CoreError::ConfigValueTooLarge {
                    length: items.len(),
                    max_length: MAX_RESOLVED_SYNTHESIZED_LIST_ITEMS,
                });
            }
            for item in items {
                validate_config_string(item)?;
            }
            return Ok(());
        }
    }
    value.validate()
}

/// Validates every option key and value inside a single scope map.
fn validate_section_options(
    scope: &ConfigScope,
    options: &BTreeMap<String, ConfigValue>,
) -> Result<(), CoreError> {
    for (key, value) in options {
        if !is_valid_option_key_for_scope(scope, key) {
            return Err(CoreError::ConfigInvalidKey);
        }
        validate_option_value_for_scope(scope, key, value)?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn borrowed_module_lookups_match_scoped_getters_without_allocating_scope() {
        let mut document = ConfigDocument::with_defaults();
        let file_handling_scope =
            ConfigScope::module("file_handling").expect("legacy module name must normalize");
        document
            .set(
                file_handling_scope,
                "pdf",
                ConfigValue::String("plugin:pdf".to_owned()),
            )
            .expect("set file-handling override");

        assert_eq!(
            document.get_module_str("app", "reduced_motion"),
            Some("system")
        );
        assert_eq!(
            document.get_module_bool("app", "restore_workspace_state"),
            Some(true)
        );
        assert_eq!(
            document.get_module_str("app", "context_menu_mode"),
            Some("classic")
        );
        assert_eq!(
            document.get_module_bool("app", "radial_marking_mode"),
            Some(true)
        );
        assert_eq!(
            document.get_module_str("app", "radial_menu_trigger"),
            Some("ctrl+right-click")
        );
        assert_eq!(
            document.get_module_string_list("app", "ribbon_order"),
            Some(&[][..])
        );
        assert_eq!(
            document.get_module_str("app", "ui_density"),
            Some("comfortable")
        );
        assert_eq!(
            document.get_module_str("app", "window_frame"),
            Some("custom")
        );
        assert_eq!(
            document.get_module_str("app", "window_header_mode"),
            Some("pinned")
        );
        assert_eq!(
            document.get_module_bool("app", "window_hover_focus"),
            Some(false)
        );
        assert_eq!(document.get_module_i64("editor", "tab_width"), Some(4));
        assert_eq!(document.get_module_str("global", "theme"), Some("dark"));
        assert_eq!(
            document.get_module_string_list("plugins", "disabled"),
            Some(&[][..])
        );
        assert_eq!(
            document.get_module_str("file-handling", "pdf"),
            Some("plugin:pdf")
        );
        assert_eq!(
            document.get_module_str("file_handling", "pdf"),
            Some("plugin:pdf")
        );
        assert!(document.get_module_section("missing").is_none());
        assert_eq!(document.get_module_str("app", "missing"), None);
    }

    #[test]
    fn json_to_config_value_rejects_oversized_arrays_before_allocation() {
        let oversized = JsonValue::Array(
            (0..=MAX_CONFIG_LIST_ITEMS)
                .map(|index| JsonValue::String(format!("item-{index}")))
                .collect(),
        );
        assert!(matches!(
            json_to_config_value(&oversized),
            Err(CoreError::ConfigValueTooLarge {
                length,
                max_length: MAX_CONFIG_LIST_ITEMS,
            }) if length == MAX_CONFIG_LIST_ITEMS + 1
        ));

        let exact_bound = JsonValue::Array(
            (0..MAX_CONFIG_LIST_ITEMS)
                .map(|index| JsonValue::String(format!("item-{index}")))
                .collect(),
        );
        let parsed = json_to_config_value(&exact_bound).expect("exact bound must succeed");
        assert!(matches!(
            parsed,
            ConfigValue::StringList(items) if items.len() == MAX_CONFIG_LIST_ITEMS
        ));
    }

    #[test]
    fn json_to_config_value_validates_strings_and_array_items_before_cloning() {
        let oversized = JsonValue::String("a".repeat(MAX_CONFIG_STRING_BYTES + 1));
        assert!(matches!(
            json_to_config_value(&oversized),
            Err(CoreError::ConfigValueTooLarge {
                length,
                max_length: MAX_CONFIG_STRING_BYTES,
            }) if length == MAX_CONFIG_STRING_BYTES + 1
        ));

        let control_char = JsonValue::String("bad\0value".to_owned());
        assert!(matches!(
            json_to_config_value(&control_char),
            Err(CoreError::ConfigControlCharacter { line: 1 })
        ));

        let exact = JsonValue::String("a".repeat(MAX_CONFIG_STRING_BYTES));
        assert!(json_to_config_value(&exact).is_ok());

        let array_with_oversized = JsonValue::Array(vec![
            JsonValue::String("ok".to_owned()),
            JsonValue::String("b".repeat(MAX_CONFIG_STRING_BYTES + 1)),
        ]);
        assert!(matches!(
            json_to_config_value(&array_with_oversized),
            Err(CoreError::ConfigValueTooLarge {
                length,
                max_length: MAX_CONFIG_STRING_BYTES,
            }) if length == MAX_CONFIG_STRING_BYTES + 1
        ));

        let array_with_control = JsonValue::Array(vec![
            JsonValue::String("ok".to_owned()),
            JsonValue::String("bad\x07item".to_owned()),
        ]);
        assert!(matches!(
            json_to_config_value(&array_with_control),
            Err(CoreError::ConfigControlCharacter { line: 1 })
        ));
    }

    #[test]
    fn config_section_to_json_converts_all_option_types_deterministically() {
        let document = ConfigDocument::with_defaults();
        let editor_scope = ConfigScope::module("editor").expect("editor scope");
        let section_json = document.section_to_json(&editor_scope);
        assert_eq!(
            section_json.get("auto_format"),
            Some(&JsonValue::Bool(true))
        );
        assert_eq!(
            section_json.get("auto_indent"),
            Some(&JsonValue::Bool(true))
        );
        assert_eq!(section_json.get("tab_width"), Some(&JsonValue::from(4)));
        assert_eq!(section_json.get("word_wrap"), Some(&JsonValue::Bool(false)));
        assert_eq!(
            section_json,
            config_section_to_json(&document.get_section(&editor_scope))
        );
    }

    #[test]
    fn with_defaults_populates_app_appearance_and_preserves_dark_theme_default() {
        let document = ConfigDocument::with_defaults();
        let app_scope = ConfigScope::module("app").expect("app scope");
        let app_section = document.get_section(&app_scope);
        let keys: Vec<&str> = app_section.keys().map(String::as_str).collect();
        assert_eq!(
            keys,
            vec![
                "context_menu_mode",
                "radial_marking_mode",
                "radial_menu_trigger",
                "reduced_motion",
                "restore_workspace_state",
                "ribbon_order",
                "ui_density",
                "window_frame",
                "window_header_mode",
                "window_hover_focus",
            ]
        );
        assert_eq!(
            app_section.get("context_menu_mode"),
            Some(&ConfigValue::String("classic".to_owned()))
        );
        assert_eq!(
            app_section.get("radial_marking_mode"),
            Some(&ConfigValue::Bool(true))
        );
        assert_eq!(
            app_section.get("radial_menu_trigger"),
            Some(&ConfigValue::String("ctrl+right-click".to_owned()))
        );
        assert_eq!(
            app_section.get("reduced_motion"),
            Some(&ConfigValue::String("system".to_owned()))
        );
        assert_eq!(
            app_section.get("restore_workspace_state"),
            Some(&ConfigValue::Bool(true))
        );
        assert_eq!(
            app_section.get("ribbon_order"),
            Some(&ConfigValue::StringList(Vec::new()))
        );
        assert_eq!(
            app_section.get("ui_density"),
            Some(&ConfigValue::String("comfortable".to_owned()))
        );
        assert_eq!(
            app_section.get("window_frame"),
            Some(&ConfigValue::String("custom".to_owned()))
        );
        assert_eq!(
            app_section.get("window_header_mode"),
            Some(&ConfigValue::String("pinned".to_owned()))
        );
        assert_eq!(
            app_section.get("window_hover_focus"),
            Some(&ConfigValue::Bool(false))
        );
        assert_eq!(document.get_module_str("global", "theme"), Some("dark"));
    }

    #[test]
    fn config_string_validation_must_reject_c1_bidi_and_bom_scalars() {
        for forbidden in [
            "csi\u{009B}31m",
            "nel\u{0085}x",
            "rlo\u{202E}txt",
            "iso\u{2066}x",
            "\u{FEFF}bom",
        ] {
            let json_value = JsonValue::String(forbidden.to_owned());
            assert!(
                matches!(
                    json_to_config_value(&json_value),
                    Err(CoreError::ConfigControlCharacter { .. })
                ),
                "must reject forbidden scalar in {forbidden:?}"
            );
            assert!(
                matches!(
                    ConfigValue::String(forbidden.to_owned()).validate(),
                    Err(CoreError::ConfigControlCharacter { .. })
                ),
                "ConfigValue::validate must reject forbidden scalar in {forbidden:?}"
            );
        }
        assert!(json_to_config_value(&JsonValue::String("line1\n\tline2\r".to_owned())).is_ok());
    }

    #[test]
    fn config_document_scoped_accessors_normalize_legacy_file_handling_variant() {
        let legacy_scope = ConfigScope::Module("file_handling".to_owned());
        let canonical_scope = ConfigScope::Module("file-handling".to_owned());

        let mut document = ConfigDocument::with_defaults();
        document
            .set(
                legacy_scope.clone(),
                "pdf",
                ConfigValue::String("external".to_owned()),
            )
            .expect("set with legacy Module variant");
        assert_eq!(
            document.get_module_str("file_handling", "pdf"),
            Some("external")
        );
        assert_eq!(
            document.get_module_str("file-handling", "pdf"),
            Some("external")
        );
        assert_eq!(document.get_str(&canonical_scope, "pdf"), Some("external"));
        assert_eq!(
            document.get_section(&legacy_scope).get("pdf"),
            Some(&ConfigValue::String("external".to_owned()))
        );
        assert_eq!(
            document.section_to_json(&legacy_scope).get("pdf"),
            Some(&JsonValue::String("external".to_owned()))
        );
        assert!(document
            .remove(&legacy_scope, "pdf")
            .expect("remove with legacy Module variant"));
        assert_eq!(document.get_str(&canonical_scope, "pdf"), None);

        let mut canonical_doc = ConfigDocument::with_defaults();
        canonical_doc
            .set(
                canonical_scope,
                "pdf",
                ConfigValue::String("external".to_owned()),
            )
            .expect("set with canonical Module variant");
        assert_eq!(
            canonical_doc.get_str(&legacy_scope, "pdf"),
            Some("external")
        );
    }

    #[test]
    fn direct_config_document_non_positive_tombstone_and_webdav_interval_fall_back_to_defaults() {
        let mut document = ConfigDocument::with_defaults();
        let sync_scope = ConfigScope::module("sync").expect("sync scope");
        for invalid in [0_i64, -5] {
            document
                .set(
                    sync_scope.clone(),
                    "tombstone_retention_days",
                    ConfigValue::Integer(invalid),
                )
                .expect("set non-positive tombstone_retention_days");
            assert_eq!(document.tombstone_retention_days(), 30);

            document
                .set(
                    sync_scope.clone(),
                    "webdav_sync_interval_seconds",
                    ConfigValue::Integer(invalid),
                )
                .expect("set non-positive webdav_sync_interval_seconds");
            assert_eq!(
                document.webdav_sync_config().sync_interval_seconds,
                DEFAULT_WEBDAV_SYNC_INTERVAL_SECONDS
            );
        }
    }
}
