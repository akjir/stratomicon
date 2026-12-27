// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Scoped plain-text `config.nom` (`STRAT-CONFIG 0.8.0` on `NOM Base 1.0.0`) models,
//! validation, codec, sync-aware mutations, legacy migration, and persistence store.

mod builders;
mod codec;
mod legacy_codec;
mod legacy_migration;
mod mutate;
mod raw_validation;
mod store;
mod types;
mod validation;

pub use self::store::McpEnabledGate;
pub use self::types::{
    config_value_to_json, json_to_config_value, ConfigDocument, ConfigScope, ConfigSnapshot,
    ConfigTier, ConfigValue, CONFIG_FILE_NAME, DEFAULT_EDITOR_TAB_WIDTH,
    DEFAULT_SERVER_BIND_ADDRESS, MAX_CONFIG_FILE_BYTES, MAX_CONFIG_LIST_ITEMS,
    MAX_CONFIG_OPTIONS_PER_SCOPE, MAX_CONFIG_SCOPES, MAX_CONFIG_STRING_BYTES, MAX_EDITOR_TAB_WIDTH,
    MIN_EDITOR_TAB_WIDTH,
};

pub(crate) use self::mutate::VaultLocalPluginPolicyRevocation;
pub(crate) use self::store::{delete_regular_config_file, ConfigStore};
pub(crate) use self::types::{
    config_section_to_json, is_valid_option_key_for_scope, NomFormatOptions, StoredPluginPolicy,
    StoredVaultRecord, MAX_KNOWN_VAULTS,
};
