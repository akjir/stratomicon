// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! One-time migration from legacy pre-1.0 [`ConfigDocument`] into canonical `STRAT-CONFIG 0.8.0`.

use std::collections::{BTreeMap, BTreeSet};

use stratomicon_library::{generate_unique_entity_id, is_valid_entity_id, NomUtcTimestamp};

use crate::error::CoreError;

use super::codec::StoredConfigFile;
use super::types::{
    ConfigDocument, ConfigScope, ConfigTier, ConfigValue, StoredPluginPolicy, StoredVaultRecord,
    MAX_CONFIG_SCOPES,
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
            if options.contains_key(candidate) && seen_legacy_ids.insert(candidate.as_str()) {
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
    let mut records = Vec::with_capacity(ordered_legacy_ids.len());
    for legacy_id in ordered_legacy_ids {
        let Some(ConfigValue::String(path)) = options.get(&legacy_id) else {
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
            path: path.clone(),
        });
    }

    let active_id = match options.get("active_id") {
        Some(ConfigValue::String(raw_active)) => id_remap.get(raw_active).cloned(),
        _ => None,
    };
    stored.set_vault_registry(&records, active_id.as_deref(), now)
}
