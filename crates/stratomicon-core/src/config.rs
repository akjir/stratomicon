// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Scoped plain-text `config.nom` (`STRAT-CONFIG 0.8.0` on `NOM Base 1.0.0`) persistence coordinator ([`ConfigStore`]).

use std::collections::BTreeMap;
use std::fs::{self, File};
use std::io::Read;
use std::path::{Path, PathBuf};

use stratomicon_library::NomUtcTimestamp;

use crate::config_nom::{
    looks_like_nom_base_file, ConfigTier, StoredConfigFile, StoredPluginPolicy, StoredVaultRecord,
};
use crate::config_parser::parse_config_nom as parse_legacy_config_nom;
use crate::error::CoreError;
use crate::fs_util::write_utf8_atomically;

pub use crate::config_types::{
    ConfigDocument, ConfigScope, ConfigSnapshot, ConfigValue, CONFIG_FILE_NAME,
    DEFAULT_EDITOR_TAB_WIDTH, DEFAULT_SERVER_BIND_ADDRESS, MAX_CONFIG_FILE_BYTES,
    MAX_CONFIG_LIST_ITEMS, MAX_CONFIG_OPTIONS_PER_SCOPE, MAX_CONFIG_SCOPES,
    MAX_CONFIG_STRING_BYTES, MAX_EDITOR_TAB_WIDTH, MIN_EDITOR_TAB_WIDTH,
};

/// Internal `CoreApi` coordinator combining `NOM Base 1.0.0` [`StoredConfigFile`], resolved
/// [`ConfigDocument`], and optional atomic disk persistence.
pub(crate) struct ConfigStore {
    config_path: Option<PathBuf>,
    document: ConfigDocument,
    stored: StoredConfigFile,
}

impl ConfigStore {
    /// Creates a new in-memory [`ConfigStore`] initialized with minimal `STRAT-CONFIG 0.8.0` state
    /// and resolved built-in defaults.
    #[must_use]
    pub(crate) fn new() -> Self {
        let stored = StoredConfigFile::new_minimal(ConfigTier::Device, NomUtcTimestamp::now());
        let document = stored.to_effective_document();
        Self {
            config_path: None,
            document,
            stored,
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

    /// Attaches `path` as the active `config.nom` file, loading `STRAT-CONFIG 0.8.0`, migrating
    /// legacy pre-1.0 files atomically, or initializing a minimal canonical `NOM 1.0.0` file.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when path validation, reading, parsing, or atomic saving fails.
    pub(crate) fn configure_path(&mut self, path: &Path) -> Result<ConfigSnapshot, CoreError> {
        validate_config_file_path(path)?;
        let loaded = if path.exists() {
            let bytes = read_bounded_config_bytes(path)?;
            if looks_like_nom_base_file(&bytes) {
                StoredConfigFile::parse_strict_bytes(&bytes, Some(ConfigTier::Device))?
            } else {
                let raw_legacy = String::from_utf8(bytes)
                    .map_err(|_| CoreError::ConfigInvalidValue { line: 1 })?;
                let legacy_doc = parse_legacy_config_nom(&raw_legacy)?;
                let migrated =
                    StoredConfigFile::from_legacy_document(&legacy_doc, NomUtcTimestamp::now())?;
                let canonical = migrated.to_canonical_nom()?;
                write_config_atomically(path, &canonical)?;
                migrated
            }
        } else {
            let initial = StoredConfigFile::new_minimal(ConfigTier::Device, NomUtcTimestamp::now());
            let canonical = initial.to_canonical_nom()?;
            write_config_atomically(path, &canonical)?;
            initial
        };

        self.document = loaded.to_effective_document();
        self.stored = loaded;
        self.config_path = Some(path.to_path_buf());
        Ok(self.snapshot())
    }

    /// Returns a read-only reference to the effective resolved [`ConfigDocument`].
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

    /// Removes one option from `scope` and atomically persists canonical `NOM 1.0.0` `config.nom`.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when validation or disk persistence fails.
    pub(crate) fn remove_option(
        &mut self,
        scope: &ConfigScope,
        key: &str,
    ) -> Result<ConfigSnapshot, CoreError> {
        let mut candidate = self.stored.clone();
        let _ = candidate.remove_option(scope, key, NomUtcTimestamp::now())?;
        self.commit_stored(candidate)
    }

    /// Parses and atomically persists raw `STRAT-CONFIG 0.8.0` (`NOM Base 1.0.0`) source text.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] on syntax, framing, duplicate scope, bound, or persistence failures.
    pub(crate) fn save_raw_nom(&mut self, raw_source: &str) -> Result<ConfigSnapshot, CoreError> {
        let parsed = StoredConfigFile::parse_strict_raw(raw_source, Some(ConfigTier::Device))?;
        self.commit_stored(parsed)
    }

    /// Persists one `file-handling` `handler <ext>` Nested Sub-Block atomically.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when validation, bounds, or disk persistence fails.
    pub(crate) fn set_file_handler(
        &mut self,
        ext_key: &str,
        override_spec: Option<(&str, Option<&str>)>,
    ) -> Result<ConfigSnapshot, CoreError> {
        let mut candidate = self.stored.clone();
        candidate.set_file_handler(ext_key, override_spec, NomUtcTimestamp::now())?;
        self.commit_stored(candidate)
    }

    /// Sets one option in `scope` and atomically persists canonical `NOM 1.0.0` `config.nom`.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when validation, bounds, or disk persistence fails.
    pub(crate) fn set_option(
        &mut self,
        scope: &ConfigScope,
        key: &str,
        value: ConfigValue,
    ) -> Result<ConfigSnapshot, CoreError> {
        self.set_option_with_quota(scope, key, value, false)
    }

    /// Sets one option in `scope`, optionally enforcing External plugin `MAX_PLUGIN_CONFIG_BYTES`.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when validation, quota, bounds, or disk persistence fails.
    pub(crate) fn set_option_with_quota(
        &mut self,
        scope: &ConfigScope,
        key: &str,
        value: ConfigValue,
        enforce_external_quota: bool,
    ) -> Result<ConfigSnapshot, CoreError> {
        let mut candidate = self.stored.clone();
        candidate.set_option(
            scope,
            key,
            value,
            enforce_external_quota,
            NomUtcTimestamp::now(),
        )?;
        self.commit_stored(candidate)
    }

    /// Persists the structured `plugins` section (`plugin <id>` sub-blocks) atomically.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when validation, bounds, or disk persistence fails.
    pub(crate) fn set_plugin_policies(
        &mut self,
        allow_external: bool,
        wasm_enabled: bool,
        policies: &BTreeMap<String, StoredPluginPolicy>,
    ) -> Result<ConfigSnapshot, CoreError> {
        let mut candidate = self.stored.clone();
        candidate.set_plugin_policies(
            allow_external,
            wasm_enabled,
            policies,
            NomUtcTimestamp::now(),
        )?;
        self.commit_stored(candidate)
    }

    /// Persists the ordered `vaults` section (`vault <10-char Base62>` sub-blocks) atomically.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when validation, bounds, or disk persistence fails.
    pub(crate) fn set_vault_registry(
        &mut self,
        vaults: &[StoredVaultRecord],
        active_id: Option<&str>,
    ) -> Result<ConfigSnapshot, CoreError> {
        let mut candidate = self.stored.clone();
        candidate.set_vault_registry(vaults, active_id, NomUtcTimestamp::now())?;
        self.commit_stored(candidate)
    }

    /// Produces a complete [`ConfigSnapshot`] with resolved effective document and canonical `NOM 1.0.0`.
    #[must_use]
    pub(crate) fn snapshot(&self) -> ConfigSnapshot {
        let raw_nom = self
            .stored
            .to_canonical_nom()
            .unwrap_or_else(|_| self.document.to_nom_string());
        ConfigSnapshot {
            config_path: self
                .config_path
                .as_ref()
                .map(|path| path.to_string_lossy().into_owned()),
            document: self.document.clone(),
            raw_nom,
        }
    }

    /// Returns a read-only reference to the underlying `NOM Base 1.0.0` [`StoredConfigFile`].
    #[must_use]
    pub(crate) const fn stored(&self) -> &StoredConfigFile {
        &self.stored
    }

    /// Persists `candidate` atomically when a disk path is attached, then commits in-memory state.
    fn commit_stored(&mut self, candidate: StoredConfigFile) -> Result<ConfigSnapshot, CoreError> {
        let raw_nom = candidate.to_canonical_nom()?;
        if let Some(path) = self.config_path.as_deref() {
            write_config_atomically(path, &raw_nom)?;
        }
        self.document = candidate.to_effective_document();
        self.stored = candidate;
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

/// Reads raw `config.nom` bytes under [`MAX_CONFIG_FILE_BYTES`] without unbounded allocation.
fn read_bounded_config_bytes(path: &Path) -> Result<Vec<u8>, CoreError> {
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
    Ok(bytes)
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

/// Writes `content` atomically via a temporary sibling file and rename.
fn write_config_atomically(path: &Path, content: &str) -> Result<(), CoreError> {
    let file_name = path
        .file_name()
        .and_then(|name| name.to_str())
        .unwrap_or(CONFIG_FILE_NAME);
    write_utf8_atomically(
        path,
        file_name,
        ".tmp",
        content,
        true,
        CoreError::InvalidVaultPathSegment,
    )
}

#[cfg(test)]
mod tests {
    use std::time::{SystemTime, UNIX_EPOCH};

    use stratomicon_library::is_valid_entity_id;

    use crate::config_types::NomFormatOptions;

    use super::*;

    #[test]
    fn config_store_creates_loads_and_persists_atomic_strat_config_0_8_0() {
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
        assert!(initial.raw_nom.starts_with("NOM 1.0.0\n\nconfig "));
        assert!(initial
            .raw_nom
            .contains("    config_spec 0.8.0\n    tier device\n"));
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
            initial
                .document
                .get_bool(&ConfigScope::module("server").expect("scope"), "auto_start"),
            Some(false)
        );

        let _ = store
            .set_option(
                &ConfigScope::module("server").expect("scope"),
                "auto_start",
                ConfigValue::Bool(true),
            )
            .expect("setting server.auto_start must persist");
        let _ = store
            .set_option(
                &ConfigScope::module("app").expect("scope"),
                "left_panel_open",
                ConfigValue::Bool(false),
            )
            .expect("setting app.left_panel_open must persist");
        let updated = store
            .set_option(
                &ConfigScope::module("app").expect("scope"),
                "right_panel_open",
                ConfigValue::Bool(false),
            )
            .expect("setting app.right_panel_open must persist");
        assert!(updated.raw_nom.contains("auto_start true\n"));
        assert!(updated.raw_nom.contains("left_panel_open false\n"));
        assert!(updated.raw_nom.contains("right_panel_open false\n"));

        let mut reloaded = ConfigStore::new();
        let loaded = reloaded
            .configure_path(&config_path)
            .expect("reloading saved config.nom must succeed");
        assert_eq!(loaded.document, updated.document);
        assert_eq!(loaded.raw_nom, updated.raw_nom);

        let _ = fs::remove_dir_all(&temp_dir);
    }

    #[test]
    fn config_store_migrates_legacy_pre_1_0_config_nom_on_load() {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("clock after epoch")
            .as_nanos();
        let temp_dir = std::env::temp_dir().join(format!(
            "stratomicon-config-migrate-{}-{nanos}",
            std::process::id()
        ));
        fs::create_dir_all(&temp_dir).expect("temp dir");
        let config_path = temp_dir.join(CONFIG_FILE_NAME);

        let legacy_raw = concat!(
            "# Legacy config\n\n",
            "config {\n",
            "    section \"global\" {\n",
            "        option \"theme\" \"light\"\n",
            "    }\n",
            "    section \"file_handling\" {\n",
            "        option \"pdf\" \"plugin:pdf\"\n",
            "    }\n",
            "    section \"vaults\" {\n",
            "        option \"active_id\" \"vlt-a1b2c3d4e5f6\"\n",
            "        option_list \"vault_ids\" \"vlt-a1b2c3d4e5f6\"\n",
            "        option \"vlt-a1b2c3d4e5f6\" \"/tmp/migrated-vault\"\n",
            "    }\n",
            "    plugin \"pdf\" {\n",
            "        option \"default_zoom\" 135\n",
            "    }\n",
            "}\n",
        );
        fs::write(&config_path, legacy_raw).expect("write legacy config");

        let mut store = ConfigStore::new();
        let migrated = store
            .configure_path(&config_path)
            .expect("legacy migration must succeed");
        assert!(migrated.raw_nom.starts_with("NOM 1.0.0\n\nconfig "));
        assert!(migrated
            .raw_nom
            .contains("    config_spec 0.8.0\n    tier device\n"));
        assert!(migrated.raw_nom.contains("theme light\n"));
        assert!(migrated.raw_nom.contains("file-handling "));
        assert!(migrated.raw_nom.contains(
            "handler pdf {\n            action plugin\n            plugin_id pdf\n        }\n"
        ));
        assert!(migrated.raw_nom.contains("pdf_config "));
        assert!(migrated.raw_nom.contains("default_zoom 135\n"));

        let (active_id, vaults) = store.stored().read_vault_entries();
        assert_eq!(vaults.len(), 1);
        assert!(is_valid_entity_id(&vaults[0].id));
        assert_eq!(active_id.as_deref(), Some(vaults[0].id.as_str()));
        assert_eq!(vaults[0].path, "/tmp/migrated-vault");

        let on_disk = fs::read_to_string(&config_path).expect("read migrated disk file");
        assert_eq!(on_disk, migrated.raw_nom);

        let _ = fs::remove_dir_all(&temp_dir);
    }

    #[test]
    fn editor_format_options_defaults_and_clamps_invalid_tab_widths() {
        let mut doc = ConfigDocument::with_defaults();
        let editor_scope = ConfigScope::module("editor").expect("editor scope");
        assert_eq!(
            doc.editor_format_options(),
            NomFormatOptions {
                auto_format: true,
                tab_width: 4,
            }
        );

        doc.set(editor_scope.clone(), "tab_width", ConfigValue::Integer(2))
            .expect("set tab_width=2");
        doc.set(
            editor_scope.clone(),
            "auto_format",
            ConfigValue::Bool(false),
        )
        .expect("set auto_format=false");
        assert_eq!(
            doc.editor_format_options(),
            NomFormatOptions {
                auto_format: false,
                tab_width: 2,
            }
        );

        for invalid_width in [0_i64, -4] {
            doc.set(
                editor_scope.clone(),
                "tab_width",
                ConfigValue::Integer(invalid_width),
            )
            .expect("set invalid non-positive width");
            assert_eq!(
                doc.editor_format_options().tab_width,
                DEFAULT_EDITOR_TAB_WIDTH
            );
        }

        doc.set(editor_scope, "tab_width", ConfigValue::Integer(64))
            .expect("set large tab_width");
        assert_eq!(doc.editor_format_options().tab_width, MAX_EDITOR_TAB_WIDTH);
    }
}
