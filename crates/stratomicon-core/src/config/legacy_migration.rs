// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! One-time migration from legacy pre-1.0 [`ConfigDocument`] into canonical `STRAT-CONFIG 0.8.0`.

use std::collections::{BTreeMap, BTreeSet};

use stratomicon_library::{generate_unique_entity_id, is_valid_entity_id, NomUtcTimestamp};

use crate::error::CoreError;
use crate::runtime::VaultPath;

use super::codec::StoredConfigFile;
use super::types::{
    ConfigDocument, ConfigScope, ConfigTier, ConfigValue, StoredPluginPolicy, StoredVaultRecord,
    MAX_CONFIG_SCOPES, MAX_KNOWN_VAULTS,
};
use super::validation::{is_valid_plugin_namespace, split_file_handler_value};

impl StoredConfigFile {
    /// Migrates a legacy pre-1.0 [`ConfigDocument`] into a canonical `tier device` `STRAT-CONFIG 0.8.0` file.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when bounds or validation fail.
    pub(crate) fn from_legacy_document(
        legacy: &ConfigDocument,
        now: NomUtcTimestamp,
    ) -> Result<Self, CoreError> {
        let mut stored = Self::new_minimal(ConfigTier::Device, now);
        for (scope, options) in legacy.sections() {
            if options.is_empty() {
                continue;
            }
            match scope {
                ConfigScope::Module(name) if name == "file_handling" || name == "file-handling" => {
                    migrate_legacy_file_handling(&mut stored, options, now)?;
                }
                ConfigScope::Module(name) if name == "plugins" => {
                    migrate_legacy_plugins(&mut stored, options, now)?;
                }
                ConfigScope::Module(name) if name == "vaults" => {
                    migrate_legacy_vaults(&mut stored, options, now)?;
                }
                ConfigScope::Module(_) | ConfigScope::Plugin(_) => {
                    stored.replace_section(scope, options, now)?;
                }
            }
        }
        Ok(stored)
    }
}

/// Migrates legacy `section "file_handling"` entries into `file-handling` `handler <ext>` sub-blocks.
fn migrate_legacy_file_handling(
    stored: &mut StoredConfigFile,
    options: &BTreeMap<String, ConfigValue>,
    now: NomUtcTimestamp,
) -> Result<(), CoreError> {
    for (extension_key, value) in options {
        if let ConfigValue::String(raw_handler) = value {
            if let Ok((action, plugin_id)) = split_file_handler_value(raw_handler) {
                stored.set_file_handler(extension_key, Some((action, plugin_id)), now)?;
            }
        }
    }
    Ok(())
}

/// Migrates legacy `section "plugins"` lists into `plugins` `plugin <id>` sub-blocks.
fn migrate_legacy_plugins(
    stored: &mut StoredConfigFile,
    options: &BTreeMap<String, ConfigValue>,
    now: NomUtcTimestamp,
) -> Result<(), CoreError> {
    let allow_external = matches!(options.get("allow_external"), Some(ConfigValue::Bool(true)));
    let wasm_enabled = !matches!(options.get("wasm_enabled"), Some(ConfigValue::Bool(false)));
    let mut policies: BTreeMap<String, StoredPluginPolicy> = BTreeMap::new();
    if let Some(ConfigValue::StringList(disabled)) = options.get("disabled") {
        for plugin_id in disabled {
            if is_valid_plugin_namespace(plugin_id) {
                policies.entry(plugin_id.clone()).or_default().enabled = Some(false);
            }
        }
    }
    stored.set_plugin_policies(allow_external, wasm_enabled, &policies, now)
}

/// Migrates legacy `section "vaults"` into ordered `vault <10-char Base62>` sub-blocks (`Appendix C`).
fn migrate_legacy_vaults(
    stored: &mut StoredConfigFile,
    options: &BTreeMap<String, ConfigValue>,
    now: NomUtcTimestamp,
) -> Result<(), CoreError> {
    let mut ordered_legacy_ids = Vec::new();
    let mut seen_legacy_ids = BTreeSet::new();
    if let Some(ConfigValue::StringList(raw_ids)) = options.get("vault_ids") {
        for candidate in raw_ids {
            if candidate != "active_id"
                && candidate != "vault_ids"
                && options.contains_key(candidate)
                && seen_legacy_ids.insert(candidate.as_str())
            {
                ordered_legacy_ids.push(candidate.clone());
            }
        }
    }
    for key in options.keys() {
        if key != "active_id" && key != "vault_ids" && seen_legacy_ids.insert(key.as_str()) {
            ordered_legacy_ids.push(key.clone());
        }
    }

    let mut id_remap = BTreeMap::new();
    let mut used_ids = BTreeSet::new();
    let mut records = Vec::with_capacity(ordered_legacy_ids.len().min(MAX_KNOWN_VAULTS));
    for legacy_id in ordered_legacy_ids {
        if records.len() >= MAX_KNOWN_VAULTS {
            break;
        }
        let Some(ConfigValue::String(raw_path)) = options.get(&legacy_id) else {
            continue;
        };
        if raw_path.trim().is_empty() {
            continue;
        }
        let Ok(parsed_path) = VaultPath::parse(raw_path) else {
            continue;
        };
        let new_id = if is_valid_entity_id(&legacy_id) && used_ids.insert(legacy_id.clone()) {
            legacy_id.clone()
        } else {
            let generated = generate_unique_entity_id(|candidate| used_ids.contains(candidate))
                .ok_or(CoreError::ConfigMaxScopesExceeded {
                    max_scopes: MAX_CONFIG_SCOPES,
                })?;
            used_ids.insert(generated.clone());
            generated
        };
        id_remap.insert(legacy_id, new_id.clone());
        records.push(StoredVaultRecord {
            id: new_id,
            path: parsed_path.as_str().to_owned(),
        });
    }

    let active_id = match options.get("active_id") {
        Some(ConfigValue::String(raw_active)) => id_remap.get(raw_active).cloned(),
        _ => None,
    };
    stored.set_vault_registry(&records, active_id.as_deref(), now)
}

#[cfg(test)]
mod tests {
    use std::fmt::Write as _;

    use super::super::legacy_codec::parse_config_nom;
    use super::*;

    #[test]
    fn legacy_vault_migration_must_filter_invalid_paths_and_cap_known_vaults_for_raw_save_validity()
    {
        let legacy_invalid_paths = concat!(
            "config {\n",
            "    section \"vaults\" {\n",
            "        option \"active_id\" \"vlt-bad\"\n",
            "        option \"vlt-bad\" \"/tmp/../escape\"\n",
            "        option \"vlt-empty\" \"\"\n",
            "        option \"vlt-good\" \"/tmp/valid-vault\"\n",
            "        option_list \"vault_ids\" \"vlt-bad\" \"vlt-empty\" \"vlt-good\"\n",
            "    }\n",
            "}\n",
        );
        let legacy_doc = parse_config_nom(legacy_invalid_paths).expect("legacy parse");
        let now = NomUtcTimestamp::parse_strict("2026-12-06T12:00:00Z").expect("timestamp");
        let migrated = StoredConfigFile::from_legacy_document(&legacy_doc, now).expect("migrate");
        let canonical = migrated.to_canonical_nom().expect("canonical");
        assert!(
            StoredConfigFile::parse_strict_raw(&canonical, Some(ConfigTier::Device)).is_ok(),
            "migrated vaults with bad legacy entries must still pass parse_strict_raw:\n{canonical}"
        );
        let (active_id, entries) = migrated.read_vault_entries();
        assert_eq!(active_id, None);
        assert_eq!(entries.len(), 1);
        assert_eq!(entries[0].path, "/tmp/valid-vault");

        let mut legacy_too_many = String::from("config {\n    section \"vaults\" {\n");
        for index in 0..65 {
            let _ = writeln!(
                legacy_too_many,
                "        option \"vlt-{index:02}\" \"/tmp/vault-{index:02}\""
            );
        }
        legacy_too_many.push_str("    }\n}\n");
        let many_doc = parse_config_nom(&legacy_too_many).expect("legacy parse 65 vaults");
        let migrated_many =
            StoredConfigFile::from_legacy_document(&many_doc, now).expect("migrate 65 vaults");
        let canonical_many = migrated_many.to_canonical_nom().expect("canonical");
        assert!(
            StoredConfigFile::parse_strict_raw(&canonical_many, Some(ConfigTier::Device)).is_ok(),
            "migrated config.nom must not exceed MAX_KNOWN_VAULTS (64)"
        );
        assert_eq!(migrated_many.read_vault_entries().1.len(), 64);
    }
}
