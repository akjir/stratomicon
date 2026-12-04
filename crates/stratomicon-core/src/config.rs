// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Scoped plain-text `config.nom` domain model, defaults, and atomic disk persistence.

use std::collections::BTreeMap;
use std::fs::{self, File};
use std::io::Read;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use crate::config_parser::{parse_config_nom, serialize_config_nom};
use crate::error::CoreError;
use crate::inline::is_valid_identifier;

/// Canonical filename for Stratomicon's plain-text configuration file.
pub const CONFIG_FILE_NAME: &str = "config.nom";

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

/// Validated, scoped plain-text configuration document pairing module and plugin sections.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ConfigDocument {
    sections: BTreeMap<ConfigScope, BTreeMap<String, ConfigValue>>,
}

impl ConfigDocument {
    /// Creates a [`ConfigDocument`] populated with canonical built-in defaults for
    /// `app`, `global`, `core`, and `server`.
    #[must_use]
    pub fn with_defaults() -> Self {
        let mut sections = BTreeMap::new();

        let mut app = BTreeMap::new();
        app.insert("left_panel_open".to_owned(), ConfigValue::Bool(true));
        app.insert("right_panel_open".to_owned(), ConfigValue::Bool(true));
        app.insert(
            "window_frame".to_owned(),
            ConfigValue::String("custom".to_owned()),
        );
        sections.insert(ConfigScope::Module("app".to_owned()), app);

        let mut global = BTreeMap::new();
        global.insert("language".to_owned(), ConfigValue::String("en".to_owned()));
        global.insert("theme".to_owned(), ConfigValue::String("dark".to_owned()));
        sections.insert(ConfigScope::Module("global".to_owned()), global);

        let mut core = BTreeMap::new();
        core.insert("seed_starter_vault".to_owned(), ConfigValue::Bool(true));
        sections.insert(ConfigScope::Module("core".to_owned()), core);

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

        Self { sections }
    }

    /// Constructs a validated [`ConfigDocument`] from parsed scoped sections.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when any scope, key, value, or bound fails validation.
    pub(crate) fn from_sections(
        sections: BTreeMap<ConfigScope, BTreeMap<String, ConfigValue>>,
    ) -> Result<Self, CoreError> {
        let document = Self { sections };
        document.validate()?;
        Ok(document)
    }

    /// Looks up one option inside `scope`.
    #[must_use]
    pub fn get(&self, scope: &ConfigScope, key: &str) -> Option<&ConfigValue> {
        self.sections.get(scope).and_then(|map| map.get(key))
    }

    /// Reads a boolean option value from `scope` when present and typed as [`ConfigValue::Bool`].
    #[must_use]
    pub fn get_bool(&self, scope: &ConfigScope, key: &str) -> Option<bool> {
        match self.get(scope, key) {
            Some(ConfigValue::Bool(flag)) => Some(*flag),
            _ => None,
        }
    }

    /// Returns a cloned map of all options stored under `scope` (empty when absent).
    #[must_use]
    pub fn get_section(&self, scope: &ConfigScope) -> BTreeMap<String, ConfigValue> {
        self.sections.get(scope).cloned().unwrap_or_default()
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
            for (key, value) in default_options {
                target_section.entry(key).or_insert(value);
            }
        }
    }

    /// Removes an option from `scope`, pruning the section if it becomes empty and is a plugin scope.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when `scope` or `key` fails identifier validation.
    pub fn remove(&mut self, scope: &ConfigScope, key: &str) -> Result<bool, CoreError> {
        scope.validate()?;
        if !is_valid_identifier(key) {
            return Err(CoreError::ConfigInvalidKey);
        }

        let removed = self
            .sections
            .get_mut(scope)
            .and_then(|options| options.remove(key))
            .is_some();

        let should_prune = matches!(scope, ConfigScope::Plugin(_))
            && self.sections.get(scope).is_some_and(BTreeMap::is_empty);
        if should_prune {
            self.sections.remove(scope);
        }
        Ok(removed)
    }

    /// Replaces all options inside `scope`, removing the scope when `options` is empty.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when the scope, keys, values, or section caps fail validation.
    pub(crate) fn replace_section(
        &mut self,
        scope: ConfigScope,
        options: BTreeMap<String, ConfigValue>,
    ) -> Result<(), CoreError> {
        scope.validate()?;
        if options.is_empty() {
            self.sections.remove(&scope);
            return Ok(());
        }
        if options.len() > MAX_CONFIG_OPTIONS_PER_SCOPE {
            return Err(CoreError::ConfigMaxOptionsExceeded {
                max_options: MAX_CONFIG_OPTIONS_PER_SCOPE,
            });
        }
        validate_section_options(&options)?;
        if !self.sections.contains_key(&scope) && self.sections.len() >= MAX_CONFIG_SCOPES {
            return Err(CoreError::ConfigMaxScopesExceeded {
                max_scopes: MAX_CONFIG_SCOPES,
            });
        }
        self.sections.insert(scope, options);
        Ok(())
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
        scope.validate()?;
        if !is_valid_identifier(key) {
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

    /// Serializes this document to canonical `config.nom` plain text.
    #[must_use]
    pub fn to_nom_string(&self) -> String {
        serialize_config_nom(self)
    }

    /// Validates all scopes, option keys, values, and collection bounds.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when any structural or size constraint is violated.
    pub fn validate(&self) -> Result<(), CoreError> {
        if self.sections.len() > MAX_CONFIG_SCOPES {
            return Err(CoreError::ConfigMaxScopesExceeded {
                max_scopes: MAX_CONFIG_SCOPES,
            });
        }
        for (scope, options) in &self.sections {
            scope.validate()?;
            if options.len() > MAX_CONFIG_OPTIONS_PER_SCOPE {
                return Err(CoreError::ConfigMaxOptionsExceeded {
                    max_options: MAX_CONFIG_OPTIONS_PER_SCOPE,
                });
            }
            validate_section_options(options)?;
        }
        Ok(())
    }
}

/// Identifies the owning namespace of every configuration option in `config.nom`.
#[derive(Clone, Debug, Eq, Hash, Ord, PartialEq, PartialOrd)]
pub enum ConfigScope {
    /// Core or application module namespace (`app`, `core`, `file_handling`, `global`, `logging`, `plugins`, `server`, `sync`, ...).
    Module(String),
    /// Plugin-owned namespace keyed by stable plugin identifier (`pdf`, `tiertask`, ...).
    Plugin(String),
}

impl ConfigScope {
    /// Constructs a validated module configuration scope (`section "<name>"`).
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::ConfigInvalidScope`] if `name` is not a valid lowercase identifier.
    pub fn module(name: impl Into<String>) -> Result<Self, CoreError> {
        let scope = Self::Module(name.into());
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

/// Internal `CoreApi` coordinator combining in-memory [`ConfigDocument`] with optional disk persistence.
pub(crate) struct ConfigStore {
    config_path: Option<PathBuf>,
    document: ConfigDocument,
}

impl ConfigStore {
    /// Creates a new in-memory [`ConfigStore`] initialized with built-in defaults.
    #[must_use]
    pub(crate) fn new() -> Self {
        Self {
            config_path: None,
            document: ConfigDocument::with_defaults(),
        }
    }

    /// Attaches a vault-local `config.nom` path only when no explicit path has been configured yet.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when reading or parsing an existing `config.nom` fails.
    pub(crate) fn attach_default_if_unset(&mut self, path: &Path) -> Result<(), CoreError> {
        if self.config_path.is_some() {
            return Ok(());
        }
        let _ = self.configure_path(path)?;
        Ok(())
    }

    /// Returns the attached on-disk `config.nom` path when present.
    #[must_use]
    pub(crate) fn config_path(&self) -> Option<&Path> {
        self.config_path.as_deref()
    }

    /// Attaches `path` as the active `config.nom` file, loading existing options or writing defaults.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when path validation, reading, parsing, or atomic saving fails.
    pub(crate) fn configure_path(&mut self, path: &Path) -> Result<ConfigSnapshot, CoreError> {
        validate_config_file_path(path)?;
        let loaded = if path.exists() {
            let raw = read_bounded_config_text(path)?;
            let mut parsed = parse_config_nom(&raw)?;
            parsed.merge_defaults();
            parsed
        } else {
            let defaults = ConfigDocument::with_defaults();
            let canonical = defaults.to_nom_string();
            write_config_atomically(path, &canonical)?;
            defaults
        };

        self.document = loaded;
        self.config_path = Some(path.to_path_buf());
        Ok(self.snapshot())
    }

    /// Returns a read-only reference to the active [`ConfigDocument`].
    #[must_use]
    pub(crate) const fn document(&self) -> &ConfigDocument {
        &self.document
    }

    /// Updates the attached on-disk `config.nom` path when its parent vault directory moved or renamed.
    pub(crate) fn remap_config_path_prefix(&mut self, old_prefix: &Path, new_prefix: &Path) {
        let Some(current_path) = self.config_path.as_deref() else {
            return;
        };
        if let Ok(suffix) = current_path.strip_prefix(old_prefix) {
            self.config_path = Some(new_prefix.join(suffix));
        }
    }

    /// Removes one option from `scope` and atomically persists `config.nom` when attached.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when validation or disk persistence fails.
    pub(crate) fn remove_option(
        &mut self,
        scope: &ConfigScope,
        key: &str,
    ) -> Result<ConfigSnapshot, CoreError> {
        let mut candidate = self.document.clone();
        let _ = candidate.remove(scope, key)?;
        self.commit_document(candidate)
    }

    /// Replaces all options in `scope` and atomically persists `config.nom` when attached.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when validation, bounds, or disk persistence fails.
    pub(crate) fn replace_section(
        &mut self,
        scope: ConfigScope,
        options: BTreeMap<String, ConfigValue>,
    ) -> Result<ConfigSnapshot, CoreError> {
        let mut candidate = self.document.clone();
        candidate.replace_section(scope, options)?;
        self.commit_document(candidate)
    }

    /// Parses and atomically persists raw `config.nom` source text.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when parsing, validation, or disk persistence fails.
    pub(crate) fn save_raw_nom(&mut self, raw_source: &str) -> Result<ConfigSnapshot, CoreError> {
        let mut parsed = parse_config_nom(raw_source)?;
        parsed.merge_defaults();
        self.commit_document(parsed)
    }

    /// Sets one option in `scope` and atomically persists `config.nom` when attached.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when validation, bounds, or disk persistence fails.
    pub(crate) fn set_option(
        &mut self,
        scope: ConfigScope,
        key: &str,
        value: ConfigValue,
    ) -> Result<ConfigSnapshot, CoreError> {
        let mut candidate = self.document.clone();
        candidate.set(scope, key, value)?;
        self.commit_document(candidate)
    }

    /// Produces a complete [`ConfigSnapshot`] from current state.
    #[must_use]
    pub(crate) fn snapshot(&self) -> ConfigSnapshot {
        ConfigSnapshot {
            config_path: self
                .config_path
                .as_ref()
                .map(|path| path.to_string_lossy().into_owned()),
            document: self.document.clone(),
            raw_nom: self.document.to_nom_string(),
        }
    }

    /// Persists `candidate` atomically when a disk path is attached, then commits in-memory state.
    fn commit_document(&mut self, candidate: ConfigDocument) -> Result<ConfigSnapshot, CoreError> {
        let raw_nom = candidate.to_nom_string();
        if raw_nom.len() > MAX_CONFIG_FILE_BYTES {
            return Err(CoreError::ConfigFileTooLarge {
                length: raw_nom.len(),
                max_length: MAX_CONFIG_FILE_BYTES,
            });
        }
        if let Some(path) = self.config_path.as_deref() {
            write_config_atomically(path, &raw_nom)?;
        }
        self.document = candidate;
        Ok(ConfigSnapshot {
            config_path: self
                .config_path
                .as_ref()
                .map(|path| path.to_string_lossy().into_owned()),
            document: self.document.clone(),
            raw_nom,
        })
    }
}

/// Reads a `config.nom` file under [`MAX_CONFIG_FILE_BYTES`] without unbounded allocation.
fn read_bounded_config_text(path: &Path) -> Result<String, CoreError> {
    let metadata = fs::metadata(path)?;
    let file_size = usize::try_from(metadata.len()).unwrap_or(usize::MAX);
    if file_size > MAX_CONFIG_FILE_BYTES {
        return Err(CoreError::ConfigFileTooLarge {
            length: file_size,
            max_length: MAX_CONFIG_FILE_BYTES,
        });
    }

    let mut file = File::open(path)?;
    let mut bytes = Vec::with_capacity(file_size);
    file.by_ref()
        .take((MAX_CONFIG_FILE_BYTES + 1) as u64)
        .read_to_end(&mut bytes)?;
    if bytes.len() > MAX_CONFIG_FILE_BYTES {
        return Err(CoreError::ConfigFileTooLarge {
            length: bytes.len(),
            max_length: MAX_CONFIG_FILE_BYTES,
        });
    }

    String::from_utf8(bytes).map_err(|_| CoreError::ConfigInvalidValue { line: 1 })
}

/// Rejects invalid config paths containing null bytes, empty strings, or traversal segments.
fn validate_config_file_path(path: &Path) -> Result<(), CoreError> {
    let raw = path.to_string_lossy();
    if raw.trim().is_empty() || raw.as_bytes().contains(&0) {
        return Err(CoreError::InvalidVaultPathSegment);
    }
    for component in path.components() {
        if matches!(component, std::path::Component::ParentDir) {
            return Err(CoreError::InvalidVaultPathSegment);
        }
    }
    Ok(())
}

/// Validates a single config string value against byte bounds and forbidden control characters.
fn validate_config_string(text: &str) -> Result<(), CoreError> {
    if text.len() > MAX_CONFIG_STRING_BYTES {
        return Err(CoreError::ConfigValueTooLarge {
            length: text.len(),
            max_length: MAX_CONFIG_STRING_BYTES,
        });
    }
    let has_forbidden_control = text
        .bytes()
        .any(|byte| (byte < 0x20 && !matches!(byte, b'\n' | b'\r' | b'\t')) || byte == 0x7F);
    if has_forbidden_control {
        return Err(CoreError::ConfigControlCharacter { line: 1 });
    }
    Ok(())
}

/// Validates every option key and value inside a single scope map.
fn validate_section_options(options: &BTreeMap<String, ConfigValue>) -> Result<(), CoreError> {
    for (key, value) in options {
        if !is_valid_identifier(key) {
            return Err(CoreError::ConfigInvalidKey);
        }
        value.validate()?;
    }
    Ok(())
}

/// Writes `content` atomically via a temporary sibling file and rename.
fn write_config_atomically(path: &Path, content: &str) -> Result<(), CoreError> {
    if let Some(parent) = path.parent() {
        if !parent.as_os_str().is_empty() {
            fs::create_dir_all(parent)?;
        }
    }
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0_u128, |duration| duration.as_nanos());
    let file_name = path
        .file_name()
        .and_then(|name| name.to_str())
        .unwrap_or(CONFIG_FILE_NAME);
    let temp_name = format!(".{file_name}.tmp.{}.{nanos}", std::process::id());
    let temp_path = path.with_file_name(temp_name);

    fs::write(&temp_path, content.as_bytes())?;
    if let Err(rename_error) = fs::rename(&temp_path, path) {
        let _ = fs::remove_file(&temp_path);
        return Err(CoreError::Io(rename_error));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn config_store_creates_loads_and_persists_atomic_config_nom() {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("clock after epoch")
            .as_nanos();
        let temp_dir = std::env::temp_dir().join(format!(
            "stratomicon-config-store-{}-{nanos}",
            std::process::id()
        ));
        let config_path = temp_dir.join(CONFIG_FILE_NAME);

        let mut store = ConfigStore::new();
        let initial = store
            .configure_path(&config_path)
            .expect("initial config creation must succeed");
        assert!(config_path.is_file());
        assert_eq!(
            initial
                .document
                .get_str(&ConfigScope::module("app").expect("scope"), "window_frame"),
            Some("custom")
        );
        assert_eq!(
            initial.document.get_bool(
                &ConfigScope::module("app").expect("scope"),
                "left_panel_open"
            ),
            Some(true)
        );
        assert_eq!(
            initial.document.get_bool(
                &ConfigScope::module("app").expect("scope"),
                "right_panel_open"
            ),
            Some(true)
        );
        assert_eq!(
            initial
                .document
                .get_bool(&ConfigScope::module("server").expect("scope"), "auto_start"),
            Some(false)
        );

        let _ = store
            .set_option(
                ConfigScope::module("server").expect("scope"),
                "auto_start",
                ConfigValue::Bool(true),
            )
            .expect("setting server.auto_start must persist");
        let _ = store
            .set_option(
                ConfigScope::module("app").expect("scope"),
                "left_panel_open",
                ConfigValue::Bool(false),
            )
            .expect("setting app.left_panel_open must persist");
        let updated = store
            .set_option(
                ConfigScope::module("app").expect("scope"),
                "right_panel_open",
                ConfigValue::Bool(false),
            )
            .expect("setting app.right_panel_open must persist");
        assert_eq!(
            updated
                .document
                .get_bool(&ConfigScope::module("server").expect("scope"), "auto_start"),
            Some(true)
        );
        assert_eq!(
            updated.document.get_bool(
                &ConfigScope::module("app").expect("scope"),
                "left_panel_open"
            ),
            Some(false)
        );
        assert_eq!(
            updated.document.get_bool(
                &ConfigScope::module("app").expect("scope"),
                "right_panel_open"
            ),
            Some(false)
        );

        let mut reloaded = ConfigStore::new();
        let loaded = reloaded
            .configure_path(&config_path)
            .expect("reloading saved config.nom must succeed");
        assert_eq!(loaded.document, updated.document);

        let _ = fs::remove_dir_all(&temp_dir);
    }
}
